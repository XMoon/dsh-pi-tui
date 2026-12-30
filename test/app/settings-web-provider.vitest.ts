/**
 * S2/PR-B §3.3/§3.4 — the `/settings` Web Search / Fetch surface (L6).
 *
 * The user-visible chain: `/settings` → the `Tools` category → `Web Search /
 * Fetch` → the EXISTING legacy editor focused on the Web section → a selector
 * commits through the ConfigPort → the row is reconciled from the authoritative
 * read-back → closing and reopening shows the committed value.
 *
 * FIXTURE (real): the production `/settings` command registration, the real
 * `TuiApp`/Settings workspace/legacy editor, the real key routing and the real
 * `VirtualTerminal` frames. STAND-IN: the Host config service behind the
 * ConfigPort sub-domain (records the exact semantic calls and owns the store the
 * read-back returns) — the real official settings plane is qualified by
 * `web-provider-rc2-integration.vitest.ts`. ABSENT: a real Session, a real model,
 * the network.
 *
 * @module @xmoon76/dsh-pi-tui/settings-web-provider.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { test, afterEach, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { WebSettingsPage, type WebSettingsFacts } from '../../src/tui/panels/web-settings-page.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type { ConfigPort, TuiSettingsDoc, WebProviderSettings } from '../../src/runtime/config-port.ts'
import { RemoteConfigPort } from '../../src/runtime/remote/config-remote.ts'
import { RemoteConfigWriteLifetime } from '../../src/runtime/remote/config-write-lifetime.ts'
import { waitForFrame } from '../support/frame-wait.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { settingsDirectPageConfig } from '../support/settings-direct-page-stubs.ts'
import { selectSettingsCategory } from '../support/settings-rail.ts'
import { SettingsRegistry } from '../../src/extension/internal/settings-registry.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import { unconfiguredPolicyObservation } from '../support/session-policy-fake.ts'
import { unavailableSessionAutoResumePort } from '../support/session-auto-resume-fake.ts'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''

const DOWN = '\x1b[B'
const HOME = '\x1b[H'
const UP = '\x1b[A'
const ENTER = '\r'
const ESC = '\x1b'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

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

/** The `web` descriptor's layer facts one page case pins: `baseId` is the
 *  deployment layer, a present `userId` means the USER layer really owns the
 *  field (its raw id; `undefined` models a present-but-empty USER value). */
function providerLayers(options: {
  readonly searchBase?: string
  readonly searchUser?: { readonly id?: string }
  readonly fetchBase?: string
  readonly fetchUser?: { readonly id?: string }
} = {}): WebProviderSettings['providerSelection'] {
  return {
    search: {
      baseId: options.searchBase,
      userSet: options.searchUser !== undefined,
      userId: options.searchUser?.id,
    },
    fetch: {
      baseId: options.fetchBase,
      userSet: options.fetchUser !== undefined,
      userId: options.fetchUser?.id,
    },
  }
}

/** Complete a page settings literal with the layer projection its case means.
 *  The default is an inherited deployment value (no USER override). */
function webSettingsOf(
  settings: Omit<WebProviderSettings, 'providerSelection'> & {
    readonly providerSelection?: WebProviderSettings['providerSelection']
  },
): WebProviderSettings {
  return {
    ...settings,
    providerSelection: settings.providerSelection ?? providerLayers({
      searchBase: settings.searchProvider,
      fetchBase: settings.fetchProvider,
    }),
  }
}

interface Harness {
  readonly vt: VirtualTerminal
  /** Every semantic Web write, in order. */
  readonly writes: readonly string[]
  /** Every `/login` | `/logout` line the section delegated. */
  readonly delegated: readonly string[]
  /** The live (fake) Host store the read-back answers from. */
  readonly store: {
    web: WebProviderSettings
    available: boolean
    failNext: string | undefined
    readThrows: boolean
    /** The message a throwing read reports (may carry hostile control text). */
    readErrorMessage: string
    /** A mounted section whose facts do not validate (read() answers undefined). */
    readUndefined: boolean
    /** Artificial delay for one Host write (the FIFO order proof). */
    writeDelayMs: number
    /** The provider id the Host actually KEEPS after a successful mutation (a
     *  competing external writer / the official store's own answer); undefined =
     *  the submitted id verbatim. */
    keptProviderValue: string | undefined
    /** Revoke currentness after the NEXT successful write (a replacement that
     *  lands after the postterminal read's DTO was published). */
    revokeAfterNextWrite: boolean
    revoked: boolean
  }
  /** How many authority reads were ISSUED (the newest-read witnesses). */
  readonly readCount: () => number
  /** How many authority reads SETTLED (returned or threw). Together with
   *  {@link readCount} this witnesses a read reaching its own settlement — the
   *  fact a wall-clock wait cannot prove. */
  readonly settledReadCount: () => number
  /** Every Host write that SETTLED (committed or rejected), in order: the
   *  authoritative settlement of the write itself, distinct from the UI's
   *  read-back verdict. */
  readonly settledWrites: () => readonly string[]
  /** Every command-owner diagnostic (debug/warn) with its safe detail. */
  readonly diagnostics: readonly { readonly level: 'debug' | 'warn'; readonly label: string; readonly detail: unknown }[]
  /** How many Web writes overlapped (must never exceed 1: ONE owner FIFO). */
  readonly maxConcurrentWrites: () => number
  /** The write labels in COMMIT order. */
  readonly log: readonly string[]
  /** Hold the NEXT authority read until the returned release is called. */
  readonly holdRead: () => () => void
  /** Hold EVERY authority read issued until the returned release is called
   *  (a page entry starts its own fresh read; a one-shot gate would miss it). */
  readonly holdAllReads: () => () => void
  /** Hold the NEXT official setter call AFTER it has really started (its
   *  `begin:` record is in {@link log} until the returned release is called:
   *  the causal FIFO witness (a queued second write cannot start). */
  readonly holdNextWrite: () => () => void
  /** Move the LIVE backend readiness (the page must gate on it). */
  readonly setReadiness: (next: 'ready' | 'stale' | 'unavailable') => void
  readonly view: () => string
  readonly invoke: (name?: string) => unknown
  readonly dispose: () => void
}

function setup(options: {
  readonly columns?: number
  readonly rows?: number
  readonly available?: boolean
  /** The stored `web.searchProvider`. Explicit `undefined` IS the Host's
   *  AUTOMATIC routing state and is kept as `undefined` — never replaced by
   *  the historical default provider; omit the field for the stored default. */
  readonly searchProvider?: string
  /** The stored `web.fetchProvider` (default `http`; the shipped deployment
   *  value is also the default layer). */
  readonly fetchProvider?: string
  /** The stored `web-deepseek-api.count` (a value outside the presets stays). */
  readonly count?: number
  /** Whether the official credential reference reads as configured. */
  readonly configured?: boolean
  /** Whether the official credential STORE is mounted (`credentials.available`). */
  readonly credentialStore?: boolean
  /** The rc.2 YAML-only advanced override facts the Host descriptor reports. */
  readonly advanced?: WebProviderSettings['advanced']
  /** The exact `web` layer facts the Host read reports. Defaults to the rc.5
   *  shipped base (no Search provider) plus a USER pin for a stored Search id,
   *  and the shipped Fetch base (`http`, no USER override). */
  readonly selection?: WebProviderSettings['providerSelection']
  /** The layer facts the Host reports AFTER an official reset (the default is
   *  the effective "single USER field removed" answer; a case modelling the
   *  rc.5 sibling-residual behaviour supplies its own). */
  readonly restoreSelection?: WebProviderSettings['providerSelection']
  /** Use a REAL RemoteConfigPort instead of the scripted ConfigPort stand-in
   *  (the mounted app → real mirror queue path). */
  readonly remoteConfig?: ConfigPort
}
= {}): Harness {
  const columns = options.columns ?? 140
  const vt = new VirtualTerminal(columns, options.rows ?? 40)
  const writes: string[] = []
  const delegated: string[] = []
  let activeWrites = 0
  let maxActiveWrites = 0
  const log: string[] = []
  const settledWrites: string[] = []
  let readGate: { readonly promise: Promise<void>; readonly release: () => void } | undefined
  let readHoldAll: { readonly promise: Promise<void>; readonly release: () => void } | undefined
  let writeGate: { readonly promise: Promise<void>; readonly release: () => void } | undefined
  let readsIssued = 0
  let readsSettled = 0
  let readiness: 'ready' | 'stale' | 'unavailable' = 'ready'
  const hostGeneration = {}
  const store = {
    available: options.available ?? true,
    failNext: undefined as string | undefined,
    readThrows: false,
    readUndefined: false,
    /** The message a throwing read reports (may carry hostile control text). */
    readErrorMessage: 'settings descriptor unreadable',
    writeDelayMs: 0,
    keptProviderValue: undefined as string | undefined,
    revokeAfterNextWrite: false,
    revoked: false,
    web: {
      searchProvider: 'searchProvider' in options ? options.searchProvider : 'deepseek-official',
      fetchProvider: options.fetchProvider ?? 'http',
      providerSelection: structuredClone(options.selection ?? providerLayers({
        // The harness default is a stored USER pin (the shipped rc.5 base has
        // no Search provider); explicit `searchProvider: undefined` is the
        // genuine automatic state with no USER override.
        searchUser: ('searchProvider' in options ? options.searchProvider : 'deepseek-official') === undefined
          ? undefined
          : { id: 'searchProvider' in options ? options.searchProvider : 'deepseek-official' },
        fetchBase: 'http',
        fetchUser: options.fetchProvider !== undefined && options.fetchProvider !== 'http'
          ? { id: options.fetchProvider }
          : undefined,
      })),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: options.count ?? 10, sendOriginalQuestion: true },
      advanced: options.advanced ?? {},
      credential: options.configured === false ? { configured: false } : { configured: true, source: 'file' },
      authority: { generation: hostGeneration, webRevision: 1, apiRevision: 1 },
    } as WebProviderSettings,
    restoreSelection: options.restoreSelection === undefined ? undefined : structuredClone(options.restoreSelection),
  }
  const bumpAuthority = (ns: 'web' | 'api'): void => {
    const authority = store.web.authority
    store.web.authority = ns === 'web'
      ? { ...authority, webRevision: authority.webRevision + 1 }
      : { ...authority, apiRevision: authority.apiRevision + 1 }
  }
  const doc: TuiSettingsDoc = { ...DEFAULT_DOC }
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
    const clientCommands = createClientCommandRegistry(parseCommand)
  const originalExecute = clientCommands.execute.bind(clientCommands)
  clientCommands.execute = async request => {
    delegated.push(request.line)
    return originalExecute(request)
  }
  const ctx = new Context()
  const write = async (
    label: string,
    apply: () => void,
    delayMs = 0,
    bump?: 'web' | 'api',
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
    activeWrites += 1
    maxActiveWrites = Math.max(maxActiveWrites, activeWrites)
    log.push(`begin:${label}`)
    try {
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
      // The causal FIFO gate: the setter has STARTED (its `begin:` record is
      // already in the log) and stays in flight until the test releases it.
      const gate = writeGate
      if (gate !== undefined) {
        writeGate = undefined
        await gate.promise
      }
      if (store.failNext !== undefined) {
        const reason = store.failNext
        store.failNext = undefined
        settledWrites.push(`failed:${label}`)
        return { ok: false, reason }
      }
      writes.push(label)
      log.push(label)
      apply()
      if (bump !== undefined) bumpAuthority(bump)
      if (store.revokeAfterNextWrite) {
        store.revokeAfterNextWrite = false
        store.revoked = true
      }
      settledWrites.push(label)
      return { ok: true }
    } finally {
      activeWrites -= 1
    }
  }
  const acceptedOrRejected = (
    result: { readonly ok: true } | { readonly ok: false; readonly reason: string },
  ): { readonly kind: 'accepted' } | { readonly kind: 'rejected'; readonly reason: string } =>
    result.ok ? { kind: 'accepted' } : { kind: 'rejected', reason: result.reason }
  const readWeb = async (): Promise<WebProviderSettings | undefined> => {
    readsIssued += 1
    const gate = readGate
    readGate = undefined
    const held = readHoldAll
    // A held read stays the snapshot of the moment it was ISSUED: a real
    // Host read cannot observe a write that happens while it is pending.
    const captured = {
      ...store.web,
      providerSelection: structuredClone(store.web.providerSelection),
      api: { ...store.web.api },
      authority: { ...store.web.authority },
    }
    const throws = store.readThrows
    const unreadable = !store.available || store.readUndefined
    try {
      if (gate !== undefined) await gate.promise
      if (held !== undefined) await held.promise
      if (throws) throw new Error(store.readErrorMessage)
      if (unreadable) return undefined
      return captured
    } finally {
      // The read's OWN settlement (returned or threw): the witness that a
      // superseded/newest read really reached its end, which a wall-clock
      // wait cannot prove.
      readsSettled += 1
    }
  }
  const diagnostics: Array<{ level: 'debug' | 'warn'; label: string; detail: unknown }> = []
  const baseDiag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const emitDebug = baseDiag.debug.bind(baseDiag)
  const emitWarn = baseDiag.warn.bind(baseDiag)
  const diag = Object.assign(baseDiag, {
    debug: (label: string, detail: unknown) => {
      diagnostics.push({ level: 'debug', label, detail })
      emitDebug(label, detail as never)
    },
    warn: (label: string, detail: unknown) => {
      diagnostics.push({ level: 'warn', label, detail })
      emitWarn(label, detail as never)
    },
  })
  const base: Record<string, unknown> = {
    ctx,
    app,
    diag,
    cwd: '/ws',
    sessionCwd: () => '/ws',
    signal: new AbortController().signal,
    clientCommands,
    recordExtensionError: () => {},
    clearExtensionError: () => {},
    captureExtensionHealthRef: () => () => {},
    currentSessionId: undefined,
    policy: unconfiguredPolicyObservation(),
    sessionAutoResume: unavailableSessionAutoResumePort(),
    captureLiveSessionScope: () => undefined,
    // C3 About seams: this fixture composes no StatusRuntime, so the
    // sessionless capture is the only reachable state (no scoped read can
    // start). The subscription STILL must return a real disposer: opening
    // `/settings` builds the About controller, its close calls `dispose()`,
    // and a non-function return would abort the TuiApp teardown and leak the
    // process slot into every later test.
    isSessionScopeCurrent: () => false,
    currentSessionStats: async () => undefined,
    sessionReader: { measureContext: () => undefined, sessionStatus: () => undefined },
    forceContextMeasurementResult: () => ({ value: undefined, observation: 'unavailable' as const }),
    backendKind: 'direct' as const,
    subscribeSessionScopeInvalidation: () => () => {},
    displayPreset: () => app.displayPreset(),
    setDisplayPreset: () => ({ kind: 'unchanged' }),
    refreshStatus: () => {},
    tuiSettings: { get: () => doc, replace: (next: TuiSettingsDoc) => { Object.assign(doc, next) } },
    config: settingsDirectPageConfig({
      // The Models reference view this file's Web->Models case opens needs a
      // mounted provider directory (the real one is the Models suite's job).
      providers: {
        available: () => true,
        listCredentialOptions: () => [],
        readCatalog: () => ({ options: [], profiles: [] }),
        readProfile: (route: string) => ({ route, configured: false, displayName: route, models: [] }),
        configGuide: () => ({ profilePatchPath: '/home/u/.dsh/profiles/pi-tui/cordis.patch.yml' }),
        writeProfile: async () => {},
        writeKeylessProfile: async () => ({ kind: 'written' as const }),
      },
      configReadiness: () => readiness,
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
      credentials: {
        available: () => options.credentialStore !== false,
        describeReference: async () => ({ configured: true, source: 'file' }),
      },
      web: {
        available: () => store.available,
        read: readWeb,
        readFresh: readWeb,
        isObservationCurrent: () => !store.revoked,
        setSearchProvider: async (id: string, _capture: WebProviderSettings) => {
          const selection = store.web.providerSelection.search
          if (store.web.searchProvider === id && selection.userSet && selection.userId === id) {
            return { kind: 'no-changes' as const }
          }
          return acceptedOrRejected(await write(`search:${id}`, () => {
            const kept = store.keptProviderValue
            store.web.searchProvider = kept ?? id
            if (kept === undefined) {
              store.web.providerSelection = {
                ...store.web.providerSelection,
                search: { baseId: store.web.providerSelection.search.baseId, userSet: true, userId: id },
              }
            }
          }, store.writeDelayMs, 'web'))
        },
        setFetchProvider: async (id: string, _capture: WebProviderSettings) => {
          const selection = store.web.providerSelection.fetch
          if (store.web.fetchProvider === id && selection.userSet && selection.userId === id) {
            return { kind: 'no-changes' as const }
          }
          return acceptedOrRejected(await write(`fetch:${id}`, () => {
            store.web.fetchProvider = id
            store.web.providerSelection = {
              ...store.web.providerSelection,
              fetch: { baseId: store.web.providerSelection.fetch.baseId, userSet: true, userId: id },
            }
          }, 0, 'web'))
        },
        restoreSearchProvider: async (_capture: WebProviderSettings) => {
          const selection = store.web.providerSelection.search
          if (!selection.userSet && store.web.searchProvider === selection.baseId) {
            return { kind: 'no-changes' as const }
          }
          return acceptedOrRejected(await write('restore-search', () => {
            const restored = store.restoreSelection?.search ?? {
              baseId: store.web.providerSelection.search.baseId,
              userSet: false,
              userId: undefined,
            }
            store.web.providerSelection = { ...store.web.providerSelection, search: { ...restored } }
            store.web.searchProvider = restored.baseId
          }, 0, 'web'))
        },
        restoreFetchProvider: async (_capture: WebProviderSettings) => {
          const selection = store.web.providerSelection.fetch
          if (!selection.userSet && store.web.fetchProvider === selection.baseId) {
            return { kind: 'no-changes' as const }
          }
          return acceptedOrRejected(await write('restore-fetch', () => {
            const restored = store.restoreSelection?.fetch ?? {
              baseId: store.web.providerSelection.fetch.baseId,
              userSet: false,
              userId: undefined,
            }
            store.web.providerSelection = { ...store.web.providerSelection, fetch: { ...restored } }
            store.web.fetchProvider = restored.baseId
          }, 0, 'web'))
        },
        setSearchApiCount: async (count: number, _capture: WebProviderSettings) => store.web.api.count === count
          ? { kind: 'no-changes' as const }
          : acceptedOrRejected(await write(`count:${count}`, () => { store.web.api.count = count }, 0, 'api')),
        setSendOriginalQuestion: async (enabled: boolean, _capture: WebProviderSettings) => store.web.api.sendOriginalQuestion === enabled
          ? { kind: 'no-changes' as const }
          : acceptedOrRejected(await write(`ori:${String(enabled)}`, () => { store.web.api.sendOriginalQuestion = enabled }, 0, 'api')),
        setSearchBilling: async (mode: string, _capture: WebProviderSettings) => store.web.api.searchBilling === mode
          ? { kind: 'no-changes' as const }
          : acceptedOrRejected(await write(`searchBilling:${mode}`, () => { store.web.api.searchBilling = mode as 'auto' | 'account' | 'api-key' }, store.writeDelayMs, 'api')),
        setFetchBilling: async (mode: string, _capture: WebProviderSettings) => store.web.api.fetchBilling === mode
          ? { kind: 'no-changes' as const }
          : acceptedOrRejected(await write(`fetchBilling:${mode}`, () => { store.web.api.fetchBilling = mode as 'auto' | 'account' | 'api-key' }, 0, 'api')),
      },
    }),
    catalog: { models: { available: () => false } },
    // The minimal REAL extension registries: this suite drives the same-lease
    // Web Settings page, never the retired legacy editor.
    extensions: { themes: new ThemeRegistry(), settings: new SettingsRegistry() } as never,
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
  }
  if (options.remoteConfig !== undefined) {
    base.config = options.remoteConfig
    base.backendKind = 'remote'
  }
  const runner = new Proxy(base, {
    get: (target, property) => property in target ? target[property as string] : () => undefined,
  }) as unknown as TuiCommandRunner
  registerTuiCommands(runner)
  const invoke = (name = 'settings'): unknown => {
    const definition = runner.clientCommands.get(name)
    assert.ok(definition?.handler !== undefined, `/${name} must be registered`)
    return (definition.handler as (invocation: { rawInput: string }) => unknown)({ rawInput: '' })
  }
  const view = (): string => vt.getViewport().map(line => line.replace(/\u001b\[[0-9;]*m/gu, '')).join('\n')
  return {
    vt,
    writes,
    delegated,
    store,
    readCount: () => readsIssued,
    settledReadCount: () => readsSettled,
    settledWrites: () => settledWrites,
    diagnostics,
    maxConcurrentWrites: () => maxActiveWrites,
    log,
    holdRead: () => {
      let release = (): void => {}
      const promise = new Promise<void>(resolve => { release = () => resolve() })
      readGate = { promise, release }
      return release
    },
    setReadiness: (next) => { readiness = next },
    holdAllReads: () => {
      let release = (): void => {}
      const promise = new Promise<void>(resolve => { release = () => resolve() })
      const record = {
        promise,
        release: () => {
          if (readHoldAll === record) readHoldAll = undefined
          release()
        },
      }
      readHoldAll = record
      return record.release
    },
    holdNextWrite: () => {
      let release = (): void => {}
      const promise = new Promise<void>(resolve => { release = () => resolve() })
      const record = {
        promise,
        release: () => {
          if (writeGate === record) writeGate = undefined
          release()
        },
      }
      writeGate = record
      return record.release
    },
    view,
    invoke,
    dispose: () => {
      startedApps.delete(app)
      if (!app.isDisposed()) app.dispose()
    },
  }
}

/** One key press, rendered to quiescence (the workspace routes input through
 *  its own render loop, so a burst without renders races the projection). */
async function key(h: Harness, data: string): Promise<void> {
  h.vt.sendInput(data)
  await h.vt.waitForRender()
}

/** Wait until the PAINTED frame satisfies `predicate`, with the read/write
 *  settlement witnesses in the failure message.
 *
 *  The wait is real rendered frames (`waitForFrame`), so success is the fact
 *  the surface shows, not a timer guess; the bound is the helper's frame
 *  budget plus the authoritative Host-side counters, so a failure says whether
 *  the Host read/write even started and whether it SETTLED. */
/** The painted (row, cell) of the LAST line containing `word`. */
function paintedPoint(h: Harness, word: string): { readonly row: number; readonly column: number } {
  const lines = h.vt.getViewport().map(line => line.replace(/\u001b\[[0-9;]*m/gu, ''))
  const row = lines.findLastIndex(line => line.includes(word))
  assert.ok(row >= 0, `${word} is not painted:\n${h.view()}`)
  const column = lines[row]!.indexOf(word)
  assert.ok(column >= 0)
  return { row, column }
}
const pressPoint = (h: Harness, row: number, column: number): void => {
  h.vt.sendInput(`\u001b[<0;${column + 1};${row + 1}M`)
}
const releasePoint = (h: Harness, row: number, column: number): void => {
  h.vt.sendInput(`\u001b[<0;${column + 1};${row + 1}m`)
}

async function settlePainted(
  h: Harness,
  label: string,
  predicate: (frame: string) => boolean,
): Promise<string> {
  try {
    await waitForFrame(() => h.view(), predicate, () => h.vt.waitForRender(), label)
  } catch (error) {
    throw new Error(`${(error as Error).message}\n`
      + `the Host reads: issued ${h.readCount()}, settled ${h.settledReadCount()}; `
      + `writes: ${JSON.stringify(h.writes)}; settled: ${JSON.stringify(h.settledWrites())}`)
  }
  return h.view()
}

/** Wait until at least `expected` authority reads have SETTLED on the Host side
 *  and the surface painted the frame after that settlement.
 *
 *  This is the currentness cases' witness: `release()` only OPENS the gate, it
 *  does not prove the read finished, so a wall-clock wait could assert absence
 *  while the read was still pending — the exact false-negative these cases
 *  exist to rule out. The counter is the Host fake's own settlement, and the
 *  extra painted frame covers the UI continuation scheduled by it. */
async function awaitReadSettlement(h: Harness, expected: number, label: string): Promise<string> {
  try {
    await waitForFrame(
      () => h.view(),
      () => h.settledReadCount() >= expected,
      () => h.vt.waitForRender(),
      label,
    )
  } catch (error) {
    throw new Error(`${(error as Error).message}\n`
      + `the Host reads: issued ${h.readCount()}, settled ${h.settledReadCount()} (expected >= ${expected})`)
  }
  // One more painted frame: the settlement's UI continuation runs on the
  // microtask queue, so observing the settled counter from a later task proves
  // it already ran; this repaint makes its effect observable in the frame.
  await h.vt.waitForRender()
  return h.view()
}

/** The write labels that have SETTLED so far (the ordering witness).
 *
 *  A test that will write the SAME label twice takes this snapshot BEFORE the
 *  action and waits for the entry after it: `settledWrites` is cumulative
 *  history, so "the label appears somewhere" would be satisfied by the earlier
 *  write and the second one could still be in flight. */
function settledWritesMark(h: Harness): number {
  return h.settledWrites().length
}

/** Wait for the write dispatched AFTER `mark` to settle (committed or rejected).
 *
 *  `mark` is {@link settledWritesMark} taken immediately before the gesture, so
 *  a repeated label cannot satisfy the wait with an older record. `label` is
 *  asserted on the NEW entry, which also proves the wait observed THIS write. */
async function awaitWriteSettlement(h: Harness, label: string, mark: number): Promise<string> {
  const matches = (): boolean => {
    const settled = h.settledWrites()
    return settled.length > mark
      && settled.slice(mark).some(entry => entry.endsWith(`:${label}`) || entry === label)
  }
  try {
    await waitForFrame(
      () => h.view(),
      matches,
      () => h.vt.waitForRender(),
      `the Host write ${label} to settle after mark ${mark}`,
    )
  } catch (error) {
    throw new Error(`${(error as Error).message}\nsettled writes: ${JSON.stringify(h.settledWrites())} (mark ${mark})`)
  }
  await h.vt.waitForRender()
  return h.view()
}

/** Move the page LIST cursor to `index` (0-based, the frozen order) from the
 *  list's own Home position. Selection only: nothing opens, nothing writes. */
async function pageListSelect(h: Harness, index: number): Promise<void> {
  await key(h, HOME)
  for (let step = 0; step < index; step += 1) await key(h, DOWN)
}

/**
 * Settle the queued authority read(s) using MICROTASK yields only. The app's
 * render is scheduled through a timer, so the command state advances while the
 * painted frame still shows the previous facts — the exact window a user's
 * Enter can arrive in.
 */
async function settleReadsWithoutRender(h: Harness, expected: number, label: string): Promise<void> {
  for (let attempt = 0; attempt < 20_000; attempt += 1) {
    if (h.settledReadCount() >= expected) return
    await Promise.resolve()
  }
  assert.fail(`${label}: the read never settled on the microtask queue (issued ${h.readCount()}, settled ${h.settledReadCount()})`)
}

/**
 * Dispatch ONE write whose queue-head PRE-read stays READABLE while the write's
 * own verification readback R1 is UNREADABLE and held.
 *
 * The pre-read is issued first and captured as readable; the Host flips to
 * unreadable before R1 is issued, then R1 is held by a fresh gate. The caller
 * releases the returned R1 when its superseded/unreadable settlement is what
 * the case is about.
 */
async function dispatchWithHeldUnreadableReadback(
  h: Harness,
  dispatch: () => Promise<void>,
): Promise<() => void> {
  const releasePre = h.holdRead()
  const readsBefore = h.readCount()
  await dispatch()
  await waitForFrame(() => h.view(), () => h.readCount() >= readsBefore + 1,
    () => h.vt.waitForRender(), 'the queue-head fresh pre-read to be issued')
  h.store.readUndefined = true
  const releaseR1 = h.holdRead()
  releasePre()
  // R1 must be ISSUED (and held) before the caller arms any broader gate: a
  // later all-reads hold must not be the thing that keeps R1 pending.
  await waitForFrame(() => h.view(), () => h.readCount() >= readsBefore + 2,
    () => h.vt.waitForRender(), 'the write readback R1 to be issued')
  return releaseR1
}

/** Open the Web page's row Detail for `index` from the LIST. */
async function openWebRow(h: Harness, index: number): Promise<void> {
  await pageListSelect(h, index)
  await key(h, ENTER)
}

/** Return from a row Detail to the page LIST at its first row. Esc from a
 *  Detail only steps back (never writes); the caller must not be at the list
 *  already, where Esc would close the page. */
async function webListTop(h: Harness): Promise<void> {
  await key(h, ESC)
  await key(h, HOME)
}

/** Highlight one candidate of the open choice (Home = first candidate, then
 *  Down). Moving the highlight never writes. */
async function chooseCandidate(h: Harness, index: number): Promise<void> {
  await key(h, HOME)
  for (let step = 0; step < index; step += 1) await key(h, DOWN)
}

/** Open `/settings` and reach the `Tools` rows level (the Web launcher's own
 *  category; Visual tools is the first row). */
async function openOtherRows(h: Harness): Promise<void> {
  h.invoke('settings')
  for (let attempt = 0; attempt < 20 && !h.view().includes('Settings ·'); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
    await h.vt.waitForRender()
  }
  await selectSettingsCategory(h.vt, 'Tools')
  await key(h, ENTER)
}

/** Move the Tools rows cursor onto the Web launcher row (label-driven, so a new
 *  neighbouring row can never silently shift this navigation again). */
async function highlightWebRow(h: Harness): Promise<void> {
  for (let step = 0; step < 6; step += 1) {
    if (/> Web Search \/ Fetch/u.test(h.view())) return
    await key(h, DOWN)
  }
  assert.fail(`the Web launcher row never owned the selection:\n${h.view()}`)
}

/** Wait for the page's SETTLED facts (the mount triggers a fresh Host read). */
async function settleWebPage(h: Harness): Promise<string> {
  return settlePainted(h, 'the Web page to paint its settled facts', frame =>
    frame.includes('Web Search Provider') && !frame.includes('Loading…'))
}

/** Drive `/settings` → Tools → Web Search / Fetch into the Web page and wait
 *  for its settled authority facts. */
async function openWebPage(h: Harness): Promise<string> {
  await openOtherRows(h)
  // Walk the Tools rows until the Web launcher really owns the selection: the
  // M5-W PR-C preference row sits between Visual tools and it.
  await highlightWebRow(h)
  await key(h, ENTER)
  return settleWebPage(h)
}

/**
 * The painted DETAIL-column text of the current Settings frame, located from
 * its pane header and joined so a fact wrapped inside the real pane width reads
 * as one phrase. The column origin follows the live wide/medium allocation; it
 * is never a hard-coded x=68/24.
 */
function detailPaneText(vt: VirtualTerminal): string {
  const rows = vt.getViewport().map(stripTerminalSequences)
  const header = rows.find(candidate => candidate.includes('Current / Detail') || candidate.includes('Details'))
  assert.ok(header !== undefined, `the detail pane header must be painted:\n${rows.join('\n')}`)
  const needle = header.includes('Current / Detail') ? 'Current / Detail' : 'Details'
  const label = header.indexOf(needle)
  const start = header[label - 1] === '[' ? label - 1 : label
  return rows.map(line => line.slice(start)).join(' ').replace(/\s+/gu, ' ').trim()
}

/** Leave the Settings surface through its real Esc ladder (the page may own a
 *  Detail/List level; the workspace itself needs the last Esc). */
async function closeWorkspace(h: Harness): Promise<void> {
  for (let attempt = 0; attempt < 8 && h.view().includes('Settings ·'); attempt += 1) await key(h, ESC)
  assert.doesNotMatch(h.view(), /Settings ·/u, 'the workspace really closed')
}

test('the workspace row reports the configured providers and opens the Web page focused', async t => {
  const h = setup({ columns: 160 })
  t.onTestFinished(h.dispose)
  h.invoke('settings')
  await h.vt.waitForRender()
  await selectSettingsCategory(h.vt, 'Tools')
  await key(h, ENTER)
  assert.match(h.view(), /Web Search \/ Fetch/u)
  // The launcher's own Detail carries the authoritative summary plus the
  // billing/credential/entry facts (the narrow row column only shows a prefix).
  await highlightWebRow(h)
  const rowView = h.view()
  const compactRow = (): string => rowView.replace(/[\u2500-\u257f│]/gu, ' ').replace(/\s+/gu, ' ')
  assert.match(rowView, /Search: DeepSeek server-side search · Fetch: HTTP/u, 'the launcher shows the authoritative provider summary')
  assert.match(rowView, /Configure Web…/u, 'the row Detail paints the ONE page entry')
  assert.match(compactRow(), /billed separately/u)
  assert.match(detailPaneText(h.vt), /not an Optional.*?Bundle/u)
  assert.match(compactRow(), /Share Original Question is on by/u,
    'the launcher explains the default share behaviour')
  assert.match(compactRow(), /default: it sends up to 128 characters/u,
    'the default shares a bounded question excerpt')
  assert.match(compactRow(), /up to 128 characters/u)
  assert.match(compactRow(), /authoritative read-back agree/u)
  assert.match(compactRow(), /credential reference/u)
  assert.match(compactRow(), /Enter opens the Web/u)

  // Enter mounts the SAME-lease Web page and triggers a FRESH Host read.
  await key(h, ENTER)
  const page = await settleWebPage(h)
  assert.match(page, /Settings · Tools · Web Search \/ Fetch/u, 'the page is the Tools row sub-view')
  // The nine frozen rows, in order, on one frame (120x40 paints the whole list).
  let previous = -1
  for (const label of ['Web Search Provider', 'Web Fetch Provider', 'Search API Result Count',
    'Share Original Question', 'Search Billing', 'Fetch Billing', 'Search API Override',
    'Fetch API Override', 'DeepSeek API Key']) {
    const at = page.indexOf(label)
    assert.ok(at > previous, `the frozen row order holds (${label}):\n${page}`)
    previous = at
  }
  assert.match(page, /Current: DeepSeek server-side search/u, 'the selected row states the real Host value')
  assert.match(page, /› DeepSeek server-side search \[current\] · server-side · model-token billed/u,
    'the current candidate carries the whole [current] chip before its note')
  assert.equal(h.readCount() >= 1, true, 'opening the page really read the Host')

  // Enter opens the Detail, the highlight moves, Enter confirms EXACTLY once.
  await key(h, ENTER)
  await chooseCandidate(h, 2) // server-side -> DeepSeek Search API
  assert.equal(h.writes.length, 0, 'choosing a candidate never writes')
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', 0)
  await settlePainted(h, 'the verified provider Detail', frame =>
    frame.includes('Current: DeepSeek Search API') && frame.includes('Saved'))
  assert.deepEqual(h.writes, ['search:deepseek-search-api'])
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api')
  assert.match(h.view(), /Saved/u, 'the write is verified by the read-back')
  assert.match(h.view(), /› DeepSeek Search API .*\[current\]/u,
    'the [current] chip follows the verified read-back')
  assert.doesNotMatch(h.view(), /› DeepSeek server-side search .*\[current\]/u, 'the old candidate loses the chip')
})

test('a failed write is reported as Could not save and never claims a save', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  h.store.failNext = 'settings mutate rejected'
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const readsBefore = h.readCount()
  await key(h, ENTER)
  const refused = await settlePainted(h, 'the failed write reported as Could not save', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.ok(h.readCount() > readsBefore + 1,
    'the command owner took the admission read AND one fresh postterminal read after the rejection')
  assert.equal(h.store.web.searchProvider, 'deepseek-official', 'the Host store keeps the previous value')
  assert.match(refused, /Could not save · settings mutate rejected/u, `the failure is reported as Could not save:\n${refused}`)
  assert.doesNotMatch(refused, /Saved/u, 'a rejected write is never Saved')
  assert.match(refused, /Current: DeepSeek server-side search/u, 'the Detail states the value the Host still holds')
})

test('two confirmed intents commit in FIFO order and never overlap', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  const release = h.holdNextWrite()
  t.onTestFinished(release)
  await openWebPage(h)
  // Intent A (search provider): dispatched, deliberately slow.
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  await key(h, ENTER)
  await waitForFrame(() => h.view(), () => h.log.includes('begin:search:deepseek-search-api'), () => h.vt.waitForRender(), 'first setter entered')
  // Intent B (count 10 -> 20) while A is still in flight: it joins the SAME
  // single FIFO, so it can only START after A settled.
  await webListTop(h)
  await openWebRow(h, 2)
  await chooseCandidate(h, 2) // 5,10,20,50 -> 20
  const markB = settledWritesMark(h)
  await key(h, ENTER)
  await settlePainted(h, 'queued second intent', frame => frame.includes('Saving…'))
  assert.deepEqual(h.log, ['begin:search:deepseek-search-api'])
  release()
  await awaitWriteSettlement(h, 'count:20', markB)
  assert.deepEqual(h.log, [
    'begin:search:deepseek-search-api',
    'search:deepseek-search-api',
    'begin:count:20',
    'count:20',
  ], 'the second intent does not even START until the first settled')
  assert.equal(h.maxConcurrentWrites(), 1, 'never two Web writes in flight at once')
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api')
  assert.equal(h.store.web.api.count, 20)
})

test('two confirmed selections end on the Host value when the second is not committed', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)

  // First: server-side -> DeepSeek Search API (verified).
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const markFirst = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', markFirst)
  await settlePainted(h, 'the first selection to paint Saved', frame =>
    frame.includes('Saved') && frame.includes('Current: DeepSeek Search API'))
  assert.deepEqual(h.writes, ['search:deepseek-search-api'])
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api')

  // Second: back to server-side, but the Host keeps the first selection.
  await webListTop(h)
  await openWebRow(h, 0)
  h.store.keptProviderValue = 'deepseek-search-api'
  await chooseCandidate(h, 1)
  const markSecond = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'search:deepseek-official', markSecond)
  const refused = await settlePainted(h, 'the refused second intent', frame =>
    frame.includes('Could not confirm save') && !frame.includes('Saving…'))
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api', 'the Host keeps the first selection')
  assert.deepEqual(h.writes, ['search:deepseek-search-api', 'search:deepseek-official'])
  assert.match(refused, /The change may have been saved/u)
  assert.doesNotMatch(refused, /Saved/u)
  assert.match(detailPaneText(h.vt), /the Host readback does not confirm the requested search USER selection/u,
    `the verdict states the readback could not prove the request:\n${refused}`)

  // The highlight follows the Host value (index 1), so the next confirm submits
  // the OTHER candidate — never the rejected intent again.
  await webListTop(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 1)
  const markThird = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'search:deepseek-official', markThird)
  assert.deepEqual(
    h.writes,
    ['search:deepseek-search-api', 'search:deepseek-official', 'search:deepseek-official'],
    'the selector sits on the value the Host kept',
  )
})

test('the page deeplink is reachable and Esc cancels without a write', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 1) // Web Fetch Provider
  assert.match(h.view(), /Current: HTTP/u)
  await chooseCandidate(h, 1) // HTTP -> DeepSeek Fetch API
  assert.equal(h.writes.length, 0, 'moving the highlight writes nothing')
  await key(h, ESC) // Detail -> list, still no write
  assert.deepEqual(h.writes, [])
  assert.match(h.view(), /Open \[Enter\]/u, 'Esc from the Detail returned to the page list')
  await key(h, ESC) // list -> Tools rows
  // The root keeps the row's Detail focus, exactly like the allowlist picker
  // return: the Tools rows are painted again with the Web row selected.
  // Assert the RETURN, not the category's row count: a new specialist row must
  // not make this journey fail. The Tools category paints its own chrome (the
  // Categories/Rows columns) with the Web row visible, and the Web page's own
  // header is gone, which is what the escape contract promises.
  const returned = h.view()
  assert.match(returned, /Settings · Tools · /u, 'the workspace still shows the Tools scope')
  // The category view is the ONLY surface that paints both columns; the Web
  // page itself paints neither, so their presence proves the page was left.
  assert.match(returned, /Categories \(\d+\)/u, 'Esc from the list returns to the Tools category')
  assert.match(returned, /Rows \(\d+\)/u, 'the category chrome is painted again')
  assert.match(returned, /Web Search \/ Fetch/u, 'the Web row is painted again')
  assert.match(h.view(), /Configure Web…/u, 'the Web row owns the frame again')
  assert.deepEqual(h.writes, [], 'the whole cancel path wrote nothing')
})

test('closing and reopening the page shows the committed values', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', 0)
  await settlePainted(h, 'the verified write', frame => frame.includes('Saved'))
  assert.deepEqual(h.writes, ['search:deepseek-search-api'])
  // Detail -> list -> Tools rows -> categories -> close.
  await webListTop(h)
  await closeWorkspace(h)
  await openWebPage(h)
  assert.match(h.view(), /Current: DeepSeek Search API/u, 'the reopened page shows the committed value')
})

test('an unavailable section offers no write and no candidates', async t => {
  const h = setup({ available: false })
  t.onTestFinished(h.dispose)
  const page = await openWebPage(h)
  assert.match(page, /Unavailable/u, 'the rows state the unreadable authority')
  assert.match(page, /the Host Web provider settings are not available on this backend/u, 'the Detail names the real reason')
  // Enter opens the read-only Detail; Enter there must not write.
  await openWebRow(h, 0)
  assert.doesNotMatch(h.view(), /Confirm \[Enter\]/u, 'no confirm affordance exists without an authority')
  await key(h, ENTER)
  await new Promise(resolve => setTimeout(resolve, 10))
  await h.vt.waitForRender()
  assert.deepEqual(h.writes, [], 'an unreadable configuration never accepts a write')
})

test('the credential row shows the reference and hands the Models deeplink to the root', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 8)
  const detail = h.view()
  assert.match(detail, /Reference: DEEPSEEK_API_KEY/u, 'the official credential reference is named')
  assert.match(detail, /State: Configured · source: file/u, 'presence/source come from the store')
  assert.match(detail, /› Configure in Models…/u, 'Configure is the active action')
  assert.match(detail, /Clear in Models…/u, 'Clear is offered for a configured reference')
  assert.doesNotMatch(detail, /secret|sk-/u, 'no secret value is ever painted')

  // Enter mounts the EXISTING Models page in the SAME lease — never `/login`.
  await key(h, ENTER)
  await settlePainted(h, 'the Models page on the DEEPSEEK_API_KEY reference', frame =>
    frame.includes('Settings · Models') && frame.includes('DEEPSEEK_API_KEY'))
  assert.match(h.view(), /Settings · Models/u, 'the root switched to the Models category')
  assert.deepEqual(h.delegated, [], 'no /login command line was executed by the Web page')
})

test('the AUTOMATIC search state reads `Search: Automatic` and an explicit Confirm writes ONCE', async t => {
  // `searchProvider: undefined` IS the Host's AUTOMATIC routing state: the
  // launcher and page state it truthfully (never `unavailable`, never a fixed
  // Search API default, no candidate painted as current), and the FIRST
  // explicit Confirm issues exactly ONE real Host write verified by read-back.
  const h = setup({ searchProvider: undefined })
  t.onTestFinished(h.dispose)
  await openOtherRows(h)
  await highlightWebRow(h)
  assert.match(h.view(), /Search: Automatic/u, 'the launcher summary states the Automatic state')
  assert.doesNotMatch(h.view(), /Search: unavailable/u)
  await key(h, ENTER)
  const page = await settleWebPage(h)
  assert.match(page, /Current: Automatic/u, 'the page states the Automatic current fact')
  assert.match(page, /› Automatic \[current\] · the Host selects per request/u,
    'the Automatic option is the real current choice, not a fabricated provider')
  await openWebRow(h, 0)
  // Confirming the CURRENT Automatic option is a real zero-write Saved: the
  // USER layer already has no override, so there is nothing to reset.
  const automaticMark = settledWritesMark(h)
  await key(h, ENTER)
  await settlePainted(h, 'the zero-write Automatic verdict', frame => frame.includes('No changes'))
  assert.deepEqual(h.writes, [], 'confirming the inherited Automatic state writes nothing')
  assert.equal(h.settledWrites().length, automaticMark)
  await chooseCandidate(h, 2) // Automatic -> DeepSeek Search API
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', 0)
  await settlePainted(h, 'the verified explicit write', frame =>
    frame.includes('Current: DeepSeek Search API') && frame.includes('Saved'))
  assert.deepEqual(h.writes, ['search:deepseek-search-api'],
    'exactly ONE real Host write, never the retired zero-write default verdict')
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api')
})

test('the Search Billing row is inert while AUTOMATIC: a stale Confirm writes nothing', async t => {
  // The official Client offers the dedicated Billing control only while the
  // DeepSeek Search API is explicitly selected; under Automatic this page
  // offers NO candidate and a stale Confirm produces ZERO Host writes while
  // the stored Billing mode stays untouched.
  const h = setup({ searchProvider: undefined })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 4) // the Search Billing row
  const detail = h.view()
  assert.match(detail, /Current: Not selected/u, 'the Billing row states the unselected fact')
  assert.doesNotMatch(detail, /› /u, 'no billing candidate is offered while Automatic')
  await key(h, ENTER)
  await new Promise(resolve => setTimeout(resolve, 10))
  await h.vt.waitForRender()
  assert.deepEqual(h.writes, [], 'the Billing row writes nothing while Automatic')
  assert.equal(h.store.web.api.searchBilling, 'auto', 'the stored Billing mode is kept, never reset')
})

test('a Billing confirm queued while writable is REFUSED after the Host moved the route, same value included', async t => {
  // The admission gates run BEFORE the already-current zero-write shortcut:
  // a Confirm queued while the Search API was explicitly selected must still
  // be REFUSED (never Saved) when the queue-head's own fresh read observes
  // a Host the stale presentation no longer describes — for the SAME value
  // and for a different one, with ZERO Host writes either way.
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 4) // the Search Billing row (writable: explicit Search API)
  assert.match(h.view(), /› Automatic/u, 'the Billing row offers its candidates')

  // R1 (a workspace refresh read) is held so the page settles on the STALE
  // writable presentation; the route moves underneath AFTER R1 captured the
  // old facts and BEFORE the commit's own fresh read R2 is issued — R2 (the
  // real gate base) then observes AUTOMATIC while the page offers candidates.
  const release = h.holdRead()
  t.onTestFinished(release)
  await key(h, 'r') // issue the held read R1
  h.store.web.searchProvider = undefined // another Host writer: explicit -> AUTOMATIC
  release() // R1 settles its stale snapshot back: the page is ready and writable again
  await settlePainted(h, 'the stale writable facts to repaint', frame =>
    frame.includes('› Automatic [current] · follows the conversation route') && !frame.includes('Loading…'))
  await key(h, ENTER) // Confirm the CURRENT value (`auto`) — R2 is the gate base
  const refused = await settlePainted(h, 'the same-value stale confirm to be refused', frame =>
    frame.includes('Could not save') && frame.includes('Current: Not selected') && !frame.includes('Saving…'))
  assert.match(refused, /EDITABLE HERE/u,
    `the refusal names the real admission cause:\n${refused}`)
  assert.doesNotMatch(refused, /Saved/u, 'a refused stale confirm is never Saved')
  assert.deepEqual(h.writes, [], 'zero Host writes for the same-value stale confirm')
  assert.equal(h.store.web.api.searchBilling, 'auto', 'the stored Billing mode is untouched')

  // The override gate takes the SAME pre-shortcut path: a confirm offered by
  // the stale presentation is refused with zero writes once the fresh read
  // observes a Host YAML override that now owns the capability.
  h.store.web.searchProvider = 'deepseek-search-api' // another Host writer pins the API again
  await key(h, ESC)
  await h.vt.waitForRender()
  await key(h, 'r')
  await openWebRow(h, 4)
  await settlePainted(h, 'the restored writable billing row', frame =>
    frame.includes('› Automatic [current] · follows the conversation route') && !frame.includes('Loading…'))
  const release2 = h.holdRead()
  t.onTestFinished(release2)
  await key(h, 'r')
  h.store.web.advanced = { searchBaseURL: 'https://gateway.example.test/deepseek/v1' } // a Host YAML override lands
  release2()
  await settlePainted(h, 'the stale no-override facts to repaint', frame =>
    frame.includes('› Automatic [current] · follows the conversation route') && !frame.includes('Loading…'))
  await key(h, ENTER) // Confirm the CURRENT value — the gate base R2 observes the override
  const refused2 = await settlePainted(h, 'the override stale confirm to be refused', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.match(refused2, /overridden by Host YAML/u)
  assert.deepEqual(h.writes, [], 'zero Host writes for the override stale confirm')
  assert.equal(h.store.web.api.searchBilling, 'auto')
})

test('a configured custom provider stays visible and offers ONLY the deployment reset', async t => {
  const h = setup({ searchProvider: 'acme-search' })
  t.onTestFinished(h.dispose)
  const page = await openWebPage(h)
  assert.match(page, /acme-search/u, 'the custom route is reported as-is')
  await openWebRow(h, 0)
  const detail = h.view()
  assert.match(detail, /Current: acme-search/u)
  assert.match(detail, /CUSTOM route/u, 'the Detail states that it is not selectable here')
  assert.doesNotMatch(detail, /› DeepSeek (server-side search|Search API)/u,
    'no official candidate is offered to REPLACE the custom route')
  assert.match(detail, /› Automatic · the Host selects per request/u,
    'the deployment composes no Search provider, so the official reset is offered')
  assert.match(detail, /Confirm \[Enter\]/u, 'the reset entry is really executable')
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'restore-search', mark)
  assert.deepEqual(h.writes, ['restore-search'], 'the ONE official unset runs, never a provider id write')
  assert.equal(h.store.web.searchProvider, undefined, 'the deployment default (Automatic) applies')
  assert.match(h.view(), /Current: Automatic/u, 'the read-back is the authority the page paints')
})

test('a queued billing decision refuses a changed Web dependency revision without dispatch', async t => {
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  const release = h.holdNextWrite()
  t.onTestFinished(release)
  await openWebPage(h)
  // Search Billing starts eligible; the independent Fetch write changes the
  // shared Web revision without removing that eligibility.
  await openWebRow(h, 1)
  await chooseCandidate(h, 1)
  await key(h, ENTER)
  await waitForFrame(() => h.view(), () => h.log.includes('begin:fetch:deepseek-fetch-api'), () => h.vt.waitForRender(), 'first setter entered')
  await webListTop(h)
  await openWebRow(h, 4)
  await chooseCandidate(h, 1)
  await key(h, ENTER)
  await settlePainted(h, 'queued billing intent', frame => frame.includes('Saving…'))
  assert.deepEqual(h.log, ['begin:fetch:deepseek-fetch-api'])
  release()
  await settlePainted(h, 'stale billing refusal', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.deepEqual(h.log, ['begin:fetch:deepseek-fetch-api', 'fetch:deepseek-fetch-api'])
  assert.equal(h.store.web.api.searchBilling, 'auto')
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api')
  assert.equal(h.store.web.fetchProvider, 'deepseek-fetch-api')
  assert.equal(h.maxConcurrentWrites(), 1)
})

test('an unreadable authority after a successful read drops to Unavailable, never a stale current', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  assert.match(h.view(), /\[current\]/u, 'the first read paints the verified state')
  await closeWorkspace(h)
  h.store.readThrows = true
  await openOtherRows(h)
  assert.match(h.view(), /Unavailable/u, 'the launcher states the failure')
  assert.doesNotMatch(h.view(), /Search: DeepSeek ser/u, 'the old summary never survives as current')
  await highlightWebRow(h)
  await key(h, ENTER)
  const page = await settlePainted(h, 'the page to paint the failed read', frame =>
    frame.includes('Web Search Provider') && !frame.includes('Loading…'))
  assert.match(page, /Unavailable/u)
  assert.match(page, /settings descriptor unreadable/u, 'the reason is the real read failure')
  assert.doesNotMatch(page, /\[current\]/u, 'no row claims a current value it cannot read')
  assert.deepEqual(h.writes, [])
})

test('a mounted but MALFORMED Web section reads as unavailable and accepts no write', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  h.store.readUndefined = true
  const page = await openWebPage(h)
  assert.match(page, /Unavailable/u, 'an unreadable section is stated, never shown as current')
  assert.doesNotMatch(page, /\[current\]/u)
  await openWebRow(h, 0)
  await key(h, ENTER)
  await new Promise(resolve => setTimeout(resolve, 10))
  await h.vt.waitForRender()
  assert.deepEqual(h.writes, [], 'a malformed section never accepts a write')
})

test('a workspace opened while the authority is pending paints Loading…, never the previous state', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  assert.match(h.view(), /\[current\]/u, 'the settled read paints the verified state')
  await closeWorkspace(h)

  const release = h.holdAllReads()
  t.onTestFinished(release)
  h.invoke('settings')
  await h.vt.waitForRender()
  await selectSettingsCategory(h.vt, 'Tools')
  await key(h, ENTER)
  const firstFrame = h.view()
  assert.match(firstFrame, /Loading…/u, `the reopened workspace is pending:\n${firstFrame}`)
  assert.doesNotMatch(firstFrame, /Search: DeepSeek ser/u,
    'the previous summary is never presented as the current state')

  // Entering the page starts its OWN fresh read, which is held too: the page's
  // first frames state Loading… instead of a last-known value.
  await highlightWebRow(h)
  await key(h, ENTER)
  const pendingPage = h.view()
  assert.match(pendingPage, /Web Search Provider/u)
  assert.match(pendingPage, /Loading…/u, `the page starts pending:\n${pendingPage}`)
  assert.doesNotMatch(pendingPage, /\[current\]/u)

  release()
  const settled = await settlePainted(h, 'the held reads to settle the page', frame =>
    frame.includes('Current: DeepSeek server-side search') && !frame.includes('Loading…'))
  assert.match(settled, /\[current\]/u)
})

test('a new read clears the previous read ERROR: pending, not a stale Unavailable', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  h.store.readThrows = true
  await openWebPage(h)
  assert.match(h.view(), /Unavailable/u, 'the failed read is stated')
  await closeWorkspace(h)

  h.store.readThrows = false
  const release = h.holdAllReads()
  t.onTestFinished(release)
  h.invoke('settings')
  await h.vt.waitForRender()
  await selectSettingsCategory(h.vt, 'Tools')
  await key(h, ENTER)
  const firstFrame = h.view()
  assert.match(firstFrame, /Loading…/u, `the reopened workspace is pending again:\n${firstFrame}`)
  // Scope to the Web launcher row: the neighbouring ACP runtime row legitimately
  // reports its own Unavailable state here, which is not this Web read's fact.
  const webLauncherLine = firstFrame.split('\n').find(line => line.includes('Web Search / Fetch')) ?? ''
  assert.doesNotMatch(webLauncherLine, /Unavailable/u, 'the previous error state does not survive into the new read')
  release()
  await settlePainted(h, 'the new read to paint the facts', frame =>
    frame.includes('Search: DeepSeek ser') && !frame.includes('Loading…'))
})

test('the workspace `r` refresh re-enters pending instead of repainting the cached summary', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await key(h, ESC) // list -> Tools rows (the Web row stays selected)
  assert.match(h.view(), /Settings · Tools/u, 'Esc restored the Workspace rows level')
  assert.match(h.view(), /Search: DeepSeek ser/u, 'the settled summary is visible on the rows level (the row value column truncates the long label with an ellipsis)')

  const release = h.holdAllReads()
  t.onTestFinished(release)
  await key(h, 'r')
  const pending = h.view()
  assert.match(pending, /Loading…/u, `the refresh enters the pending state:\n${pending}`)
  assert.doesNotMatch(pending, /Search: DeepSeek ser/u, 'the cached summary is not repainted while the read is pending')
  release()
  await settlePainted(h, 'the refreshed read to paint the facts', frame =>
    frame.includes('Search: DeepSeek ser') && !frame.includes('Loading…'))
})

test('entering the Web page paints Loading…, never the last-known value', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  assert.match(h.view(), /\[current\]/u, 'the settled page paints the verified state')
  await key(h, ESC)
  assert.match(h.view(), /Settings · Tools/u)

  // The page's own mount read is held: its first frame states Loading….
  const release = h.holdAllReads()
  t.onTestFinished(release)
  await key(h, ENTER)
  const pending = h.view()
  assert.match(pending, /Loading…/u, `the page starts pending:\n${pending}`)
  assert.doesNotMatch(pending, /\[current\]/u,
    'no row claims a current value while the read is in flight')
  release()
  const settled = await settlePainted(h, 'the mounted read to repaint the verified state', frame =>
    /\[current\]/u.test(frame) && frame.includes('Current: DeepSeek server-side search'))
  assert.doesNotMatch(settled, /Loading…/u)
})

test('a page reopened after a FAILED read states Loading…, not the stale error', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  h.store.readThrows = true
  await openWebPage(h)
  assert.match(h.view(), /Unavailable/u, 'the failure is stated')
  await key(h, ESC)

  h.store.readThrows = false
  const release = h.holdAllReads()
  t.onTestFinished(release)
  await key(h, ENTER)
  const pending = h.view()
  assert.match(pending, /Loading…/u, `the reopened page is pending:\n${pending}`)
  assert.doesNotMatch(pending, /Current: Unavailable/u, 'the previous read error does not survive into the new read')
  release()
  await settlePainted(h, 'the reopened page to repaint the settled facts', frame =>
    frame.includes('Current: DeepSeek server-side search') && !frame.includes('Loading…'))
})

test('an OLD read settling after a write never repaints the page with the pre-write state', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  assert.match(h.view(), /Current: DeepSeek server-side search/u)
  await key(h, ESC) // list -> Tools rows

  // R1 observes the pre-write Host and is held; the page's own entry read (R2)
  // supersedes it before any write.
  const releaseR1 = h.holdRead()
  t.onTestFinished(releaseR1)
  await key(h, 'r')
  assert.match(h.view(), /Loading…/u, 'R1 is pending on the rows level')
  await key(h, ENTER)
  const settledPage = await settlePainted(h, 'the page entry read R2 to settle', frame =>
    frame.includes('Current: DeepSeek server-side search') && !frame.includes('Loading…'))

  // A real write, then the held R1 settles: its pre-write snapshot must not
  // overwrite the committed facts.
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const markWrite = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', markWrite)
  await settlePainted(h, 'the verified write', frame => frame.includes('Saved'))

  const settledBeforeRelease = h.settledReadCount()
  releaseR1()
  await awaitReadSettlement(h, settledBeforeRelease + 1, 'the stale pre-write read to settle')
  const after = h.view()
  assert.match(after, /Current: DeepSeek Search API/u, `the committed facts survive the stale settlement:\n${after}`)
  assert.doesNotMatch(after, /Current: DeepSeek server-side search/u, 'the pre-write value never comes back')
})

test('a SUPERSEDED write readback never decides the verdict', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)

  // The queue-head pre-read stays readable; the write's readback R1 observes
  // an UNREADABLE Host and is held while a NEWER read R2 (the page's `r`)
  // observes the post-write facts.
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const markMutation = settledWritesMark(h)
  const releaseR1 = await dispatchWithHeldUnreadableReadback(h, () => key(h, ENTER))
  t.onTestFinished(releaseR1)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', markMutation)
  assert.match(h.view(), /Saving…/u, 'the write really issued its verification read (R1 is pending)')

  h.store.readUndefined = false
  await key(h, 'r')
  const newer = await settlePainted(h, 'the newer read R2 to commit the post-write facts', frame =>
    frame.includes('Current: DeepSeek Search API') && !frame.includes('Loading…'))
  assert.doesNotMatch(newer, /Could not save|Could not confirm save/u, 'R2 committed the post-write facts')

  // R1 settles now (unreadable, superseded): it must not turn the committed
  // result into a stale verdict.
  const settledBeforeRelease = h.settledReadCount()
  releaseR1()
  await awaitReadSettlement(h, settledBeforeRelease + 1, 'the superseded readback to settle')
  const after = h.view()
  assert.doesNotMatch(after, /Could not save|Could not confirm save/u,
    `no stale verdict leaks into the surface:\n${after}`)
  assert.match(after, /Current: DeepSeek Search API/u, 'the newest facts survive')
})

test('a superseded readback settling while the newer read is STILL pending never judges', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)

  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const markR1Write = settledWritesMark(h)
  const releaseR1 = await dispatchWithHeldUnreadableReadback(h, () => key(h, ENTER))
  t.onTestFinished(releaseR1)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', markR1Write)
  assert.match(h.view(), /Saving…/u, 'R1 is pending')

  // R2 is ALSO held, so it is pending when R1 settles.
  h.store.readUndefined = false
  const releaseR2 = h.holdAllReads()
  t.onTestFinished(releaseR2)
  await key(h, 'r')
  assert.match(h.view(), /Loading…/u, 'the newer read R2 is still pending')

  const settledBeforeR1 = h.settledReadCount()
  releaseR1()
  const settledAfterR1 = await awaitReadSettlement(h, settledBeforeR1 + 1, 'the superseded readback R1 to settle')
  assert.doesNotMatch(settledAfterR1, /Could not save|Could not confirm save/u,
    `a superseded readback must not judge while the newer read is pending:\n${settledAfterR1}`)

  // R2 settles: the newest facts decide.
  const settledBeforeR2 = h.settledReadCount()
  releaseR2()
  await awaitReadSettlement(h, settledBeforeR2 + 1, 'the newest read R2 to settle')
  const settled = await settlePainted(h, 'the newest read to paint its facts', frame =>
    frame.includes('Current: DeepSeek Search API') && !frame.includes('Loading…'))
  assert.doesNotMatch(settled, /Could not save|Could not confirm save/u, `the newest facts win:\n${settled}`)
})

test('a verified billing write reads back the committed mode on its own row', async t => {
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 4) // the Search Billing row
  assert.match(h.view(), /Current: Automatic/u)
  assert.match(h.view(), /Confirm \[Enter\]/u)
  await chooseCandidate(h, 1) // Automatic -> Account
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'searchBilling:account', mark)
  await settlePainted(h, 'the verified billing write', frame =>
    frame.includes('Saved') && frame.includes('Current: Account'))
  assert.deepEqual(h.writes, ['searchBilling:account'], 'the mutation committed to the exact field')
  assert.equal(h.store.web.api.searchBilling, 'account')
  assert.equal(h.store.web.api.fetchBilling, 'auto', 'the Search billing write never touches Fetch')
})

test('a settled unknown in the list is not a Detail task seat: a clean parent change retires the page', async t => {
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 4) // Search Billing
  await chooseCandidate(h, 1)
  // The ACTIVE choice Detail owns the local task seat: a real parent rail click
  // is refused with no write and no focus transfer.
  const writesBeforeChoice = h.writes.length
  const choiceRail = paintedWordCell(h, 'Appearance')
  pointerClick(h, choiceRail.row, choiceRail.column + 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /Settings · Tools · Web Search \/ Fetch/u,
    'the active choice Detail keeps the workbench')
  assert.match(h.view(), /› Account/u, 'the local choice stays selected')
  assert.equal(h.writes.length, writesBeforeChoice, 'the refused parent click writes nothing')
  // Force the write's verification readback unreadable, so the settled row is a
  // visible unknown rather than a save or a refusal.
  const releasePre = h.holdRead()
  t.onTestFinished(releasePre)
  const readsBefore = h.readCount()
  await key(h, ENTER)
  await waitForFrame(() => h.view(), () => h.readCount() >= readsBefore + 1,
    () => h.vt.waitForRender(), 'the queue-head fresh pre-read to be issued')
  h.store.readUndefined = true
  releasePre()
  await waitForFrame(() => h.view(), () => h.readCount() >= readsBefore + 2,
    () => h.vt.waitForRender(), 'the write readback to be issued')
  const unknown = await settlePainted(h, 'the settled unknown verdict', frame =>
    frame.includes('Could not confirm save') && !frame.includes('Saving…'))
  assert.deepEqual(h.writes, ['searchBilling:account'], 'the exact billing mutation was accepted')
  assert.equal(h.store.web.api.searchBilling, 'account')
  assert.ok(detailPaneText(h.vt).includes('the Host readback after the write was unavailable'),
    `the Detail states what could not be observed:
${unknown}`)
  assert.doesNotMatch(unknown, /Saved/u, 'an unreadable read-back is never a save')
  // The visible unknown is a Detail-held task seat: a parent rail click is
  // refused until the user's own Detail Back ends that seat.
  const writesBeforeUnknown = h.writes.length
  await settlePointerClick(h)
  const unknownRail = paintedWordCell(h, 'Conversation')
  pointerClick(h, unknownRail.row, unknownRail.column + 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /Settings · Tools · Web Search \/ Fetch/u,
    'the unknown Detail keeps the workbench')
  assert.match(h.view(), /Could not confirm save/u, 'the unknown verdict stays visible')
  assert.equal(h.writes.length, writesBeforeUnknown, 'the refused parent click never replays')
  // The explicit Detail Back ends the local task seat; the warning stays on the
  // list row but the user is now deliberately in the clean list.
  await key(h, ESC)
  assert.match(h.view(), /Could not confirm save/u, 'the list keeps the warning')
  assert.match(h.view(), /Open \[Enter\]/u, 'the list owns the seat again')
  const writesBefore = h.writes.length
  await settlePointerClick(h)
  const appearance = paintedWordCell(h, 'Appearance')
  pointerClick(h, appearance.row, appearance.column + 1)
  await waitForFrame(() => h.view(),
    () => h.view().includes('Configured theme') && h.view().includes('Settings · Categories'),
    () => h.vt.waitForRender(), 'the clean parent category change')
  assert.doesNotMatch(h.view(), /Settings · Tools · Web Search \/ Fetch/u,
    'the retired page is gone')
  assert.equal(h.writes.length, writesBefore, 'the parent retire never replays or writes')
})

/** One SUPERSEDED billing-readback scenario over the frozen sizes: R1 (the
 *  write's verification read) observes an UNREADABLE Host and is held; R2 (the
 *  page's `r`) observes the NEWEST facts and is also held. R1 settles while R2
 *  is pending, then R2 decides. A verdict from the superseded R1 would be wrong
 *  in every scenario. */
function supersededBillingCase(
  name: string,
  arrangeNewest: (h: Harness) => void,
  assertVerdict: (frame: string, h: Harness) => Promise<void> | void,
): void {
  for (const [columns, rows] of SUPERSEDED_SIZES) {
    test(`a superseded billing readback is judged by the NEWEST read at ${columns}x${rows}: ${name}`, async t => {
      const h = setup({ columns, rows, searchProvider: 'deepseek-search-api' })
      t.onTestFinished(h.dispose)
      await openWebPage(h)
      await openWebRow(h, 4) // the Search Billing row
      await chooseCandidate(h, 1) // Automatic -> Account
      // Readable pre-read; the write's readback R1 is unreadable and held.
      const releasePre = h.holdRead()
      const readsBefore = h.readCount()
      await key(h, ENTER) // dispatch the billing write
      await waitForFrame(() => h.view(), () => h.readCount() >= readsBefore + 1,
        () => h.vt.waitForRender(), 'the queue-head fresh pre-read to be issued')
      h.store.readUndefined = true
      const releaseR1 = h.holdRead()
      t.onTestFinished(releaseR1)
      releasePre()
      await waitForFrame(() => h.view(), () => h.readCount() >= readsBefore + 2,
        () => h.vt.waitForRender(), 'the write readback R1 to be issued')
      await settlePainted(h, 'the billing row to state Saving…', frame => frame.includes('Saving…'))

      h.store.readUndefined = false
      arrangeNewest(h)
      const releaseR2 = h.holdAllReads()
      t.onTestFinished(releaseR2)
      // Leave the Detail (zero write): the dispatched write keeps settling in
      // the command owner, and the page's own `r` then starts the NEWER read R2.
      await key(h, ESC)
      await key(h, 'r')
      assert.match(h.view(), /Loading…/u, 'the newer read R2 is pending')

      const settledBeforeR1 = h.settledReadCount()
      releaseR1()
      await awaitReadSettlement(h, settledBeforeR1 + 1, 'the superseded readback R1 to settle')
      assert.doesNotMatch(h.view(), /Could not save|Could not confirm save/u,
        `a superseded readback must not judge while the newer read is pending:\n${h.view()}`)

      const settledBeforeR2 = h.settledReadCount()
      releaseR2()
      await awaitReadSettlement(h, settledBeforeR2 + 1, 'the newest read R2 to settle')
      await settlePainted(h, 'the newest read to paint its verdict', frame =>
        !frame.includes('Loading…') && !frame.includes('Saving…'))
      await assertVerdict(h.view(), h)
    })
  }
}

/** The frozen sizes for the changed verdict sink. */
const SUPERSEDED_SIZES = [[120, 40], [80, 10], [44, 20]] as const

supersededBillingCase(
  'the newest read observed the submitted billing mode',
  () => {},
  async (frame, h) => {
    assert.doesNotMatch(frame, /Could not save|Could not confirm save/u, `a verified write leaves no verdict:\n${frame}`)
    // The billing row's Detail paints the authoritative mode: the candidate
    // carrying the [current] chip is positioned from the committed identity, so
    // seeing Account highlighted as current proves the newest read decided
    // (a tiny viewport may crop the Current: line itself).
    await openWebRow(h, 4)
    assert.match(h.view(), /› Account \[current\] · signed-in account only/u,
      `the row opens on the verified billing mode:\n${h.view()}`)
    await key(h, ESC)
  },
)

supersededBillingCase(
  'the Host kept another billing mode',
  h => { h.store.web.api.searchBilling = 'api-key' },
  async (frame, h) => {
    // R1 was UNREADABLE: its answer would be the superseded snapshot's
    // `Could not confirm save`. The NEWEST facts prove an accepted write whose
    // readback differs, which is `Could not confirm save` — never a refusal.
    assert.match(frame, /Could not confirm save/u, `a kept value is reported as Could not confirm save:\n${frame}`)
    assert.doesNotMatch(frame, /Could not save/u, `the superseded snapshot never decides:\n${frame}`)
    if (!frame.includes('the Host readback keeps "api-key"')) {
      // The narrow page paints only the list, so the kept mode is read from the
      // row Detail, which always paints the authoritative value.
      await openWebRow(h, 4)
      assert.match(h.view(), /Current: API key|› API key \[current\]/u,
        `the row paints the value the Host keeps:\n${h.view()}`)
      await key(h, ESC)
    }
  },
)

supersededBillingCase(
  'the newest read could not read the Host',
  h => { h.store.readUndefined = true },
  (frame) => {
    assert.match(frame, /Could not confirm save/u, `an unobservable result is Could not confirm save:\n${frame}`)
    assert.doesNotMatch(frame, /Could not save/u)
  },
)

test('a stored count outside the presets stays readable and navigation never rewrites it', async t => {
  const h = setup({ count: 7 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 2)
  const frame = h.view()
  assert.match(frame, /Current: 7/u, `the raw Host integer is reported exactly:\n${frame}`)
  // The four presets are offered, but NONE claims to be current (the stored 7
  // is not one of them).
  for (const preset of ['5', '10', '20', '50']) assert.match(frame, new RegExp(`[› ] ${preset}`, 'u'))
  const countLine = frame.split('\n').find(line => line.includes('› 5')) ?? ''
  assert.doesNotMatch(countLine, /\[current\]/u, 'no preset claims the stored 7 as current')
  await key(h, ENTER) // open the Detail
  assert.match(h.view(), /Current: 7/u)
  assert.deepEqual(h.writes, [], 'browsing a non-preset count writes nothing')
})

test('Clear in Models… is painted as a disabled fact and is never focusable', async t => {
  const h = setup({ configured: false })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 8)
  await key(h, ENTER)
  const detail = h.view()
  assert.match(detail, /State: Not configured/u)
  assert.match(detail, /Clear in Models… \(unavailable\)/u, `the disabled action is named:\n${detail}`)
  // The CURSOR only visits enabled actions (the disabled Clear is a fact, not a
  // target): Down cannot move the highlight onto it and the bar still describes
  // the ONE action Enter would really run (Configure).
  assert.doesNotMatch(detail, /› Clear in Models…/u, 'the disabled Clear never owns the cursor')
  await key(h, DOWN)
  assert.match(h.view(), /› Configure in Models…/u, 'the cursor stays on the ONE enabled action')
  assert.match(h.view(), /Open in Models… \[Enter\]/u, 'the bar describes the enabled action the cursor owns')
  assert.doesNotMatch(h.view(), /› Clear in Models…\(unavailable\)/u)
  assert.deepEqual(h.writes, [])
})

test('no credential action is offered when the store is unavailable, and the bar says so', async t => {
  const h = setup({ credentialStore: false })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 8)
  await key(h, ENTER)
  const detail = h.view()
  assert.match(detail, /The official credential store is unavailable/u)
  assert.doesNotMatch(detail, /Open in Models… \[Enter\]/u, 'no false Enter affordance without an action')
  assert.match(detail, /Back \[Esc\]/u)
  await key(h, ENTER)
  assert.doesNotMatch(h.view(), /Settings · Models/u)
  assert.deepEqual(h.writes, [])
})

test('a stale backend keeps the readable facts but offers no candidate and dispatches nothing', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  h.setReadiness('stale')
  await key(h, 'r') // the read is still readable; the backend is not current
  await settlePainted(h, 'the stale refusal', frame => frame.includes('reconnecting'))
  await pageListSelect(h, 0)
  await key(h, ENTER)
  const detail = h.view()
  assert.match(detail, /Last-known · read-only: DeepSeek server-side search/u, 'the readable fact is demoted, not presented as current')
  assert.match(detail, /read-only until it reconnects/u, `the refusal names the reason:\n${detail}`)
  assert.doesNotMatch(detail, /Confirm \[Enter\]/u, 'no Confirm affordance exists on a non-current backend')
  await key(h, ENTER)
  assert.deepEqual(h.writes, [], 'a stale backend dispatches nothing')
  // Recovery: a ready backend + a fresh read restore the candidates.
  h.setReadiness('ready')
  await key(h, 'r')
  await settlePainted(h, 'the recovered candidates', frame => frame.includes('Confirm [Enter]'))
  await chooseCandidate(h, 2) // server-side (the current value) -> DeepSeek Search API
  await key(h, ENTER)
  await settlePainted(h, 'the recovered verified write', frame => frame.includes('Saved'))
  assert.deepEqual(h.writes, ['search:deepseek-search-api'])
})

test('an external clear while the cursor sits on Clear clamps it to the still-enabled action', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 8)
  await key(h, ENTER) // credential Detail
  await key(h, DOWN) // Configure -> Clear (both enabled)
  assert.match(h.view(), /› Clear in Models…/u)
  // The reference is cleared OUTSIDE this surface: the fresh read removes Clear
  // from the selectable set under the cursor.
  h.store.web.credential = { configured: false }
  await key(h, 'r')
  await settlePainted(h, 'the fresh Not-configured facts', frame => frame.includes('State: Not configured'))
  assert.match(h.view(), /› Configure in Models…/u, `the cursor is clamped onto the enabled action:\n${h.view()}`)
  assert.doesNotMatch(h.view(), /› Clear in Models…/u)
  assert.match(h.view(), /Clear in Models… \(unavailable\)/u)
  assert.match(h.view(), /Open in Models… \[Enter\]/u, 'the bar describes the action Enter really runs')
  // Enter really runs the clamped Configure (never a silent no-op).
  await key(h, ENTER)
  await settlePainted(h, 'the clamped Configure deeplink', frame =>
    frame.includes('Settings · Models') && frame.includes('API Key Reference'))
  assert.match(h.view(), /DEEPSEEK_API_KEY/u)
})

test('a resize that clips the credential actions removes the Enter affordance and the hit target', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 8)
  await key(h, ENTER) // credential Detail
  await key(h, DOWN) // Configure -> Clear
  assert.match(h.view(), /Open in Models… \[Enter\]/u)
  // Tall -> very short: this frame grants ONE Detail row (the reference line),
  // so the actions are cropped out of the CURRENT frame.
  h.vt.resize(120, 4)
  await h.vt.waitForRender()
  const clipped = h.view()
  assert.doesNotMatch(clipped, /Open in Models… \[Enter\]/u, `the clipped frame must not advertise Enter:\n${clipped}`)
  assert.match(clipped, /Refresh \[R\] · Back \[Esc\]/u, 'only the read refresh is offered')
  // No hit target either: Enter cannot navigate.
  await key(h, ENTER)
  assert.doesNotMatch(h.view(), /Settings · Models/u, 'Enter on a cropped action never navigates')
  // Tall again: the action is really painted and advertised once more.
  h.vt.resize(120, 40)
  await h.vt.waitForRender()
  assert.match(h.view(), /› Clear in Models…/u, 'the restored frame paints the action cursor')
  assert.match(h.view(), /Open in Models… \[Enter\]/u, 'the restored frame advertises the Enter')
})

test('an EXTERNAL provider change after the page read is never overwritten by a stale base', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  // The page's Detail was built from the official read...
  await openWebRow(h, 0)
  assert.match(h.view(), /Current: DeepSeek server-side search/u)
  // ...another Host writer then installs a CUSTOM route while the page is open.
  h.store.web.searchProvider = 'acme-search'
  h.store.web.providerSelection = providerLayers({ searchUser: { id: 'acme-search' }, fetchBase: 'http' })
  // Confirm without refreshing the page: the queue head must re-read the Host
  // and refuse with ZERO writes instead of overwriting the external value.
  await chooseCandidate(h, 2)
  await key(h, ENTER)
  const refused = await settlePainted(h, 'the external custom route refusal', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.deepEqual(h.writes, [], 'the stale base never dispatches a Host write')
  assert.equal(h.store.web.searchProvider, 'acme-search', 'the external custom route is preserved')
  assert.match(detailPaneText(h.vt), /the Host Web selection changed since the page read it/u,
    `the refusal states the stale decision no longer describes the Host:\n${refused}`)
  assert.match(refused, /Current: acme-search/u, 'the fresh authority facts replace the stale snapshot')
})

test('a HOST error reason with ANSI/OSC/CR/LF is sanitized at the display boundary', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  h.store.readThrows = true
  h.store.readErrorMessage = 'bad \u001b[31mhost\u001b[0m \u001b]0;pwn\u0007 line\nbreak\rcr'
  await openWebPage(h)
  await openWebRow(h, 0)
  const frame = h.view()
  assert.match(frame, /bad host/u, `the readable part of the reason survives:\n${frame}`)
  assert.doesNotMatch(frame, /\u001b/u, `no escape byte reaches the frame:\n${JSON.stringify(frame)}`)
  assert.doesNotMatch(frame, /pwn/u, 'an OSC payload is never painted')
  assert.match(frame, /line break/u, 'CR/LF are collapsed instead of escaping the row budget')
  await key(h, ENTER)
  assert.deepEqual(h.writes, [])
})

test('a HOST failure reason with control text is sanitized inside the billing verdict', async t => {
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 4)
  await chooseCandidate(h, 1)
  h.store.failNext = 'rejected \u001b[31mred\u001b[0m \u001b]0;title\u0007'
  await key(h, ENTER)
  const frame = await settlePainted(h, 'the sanitized billing error', frame => frame.includes('Could not save'))
  assert.match(frame, /rejected red/u, `the readable reason survives:\n${frame}`)
  assert.doesNotMatch(frame, /\u001b/u, 'no escape byte reaches the frame')
  assert.doesNotMatch(frame, /title/u, 'the OSC payload is never painted')
})

test('the wheel scrolls a cropped list by moving the visible selection (44 and 80 columns)', async t => {
  // 44×8: a 4-row list viewport.
  const narrow = setup({ columns: 44, rows: 8 })
  try {
    await openWebPage(narrow)
    const contentTop = 3 // header + metadata + rule
    narrow.vt.sendInput(`\x1b[<65;5;${contentTop + 1}M`)
    await narrow.vt.waitForRender()
    assert.match(narrow.view(), /> Web Fetch Provider/u, `the wheel moved the selection:\n${narrow.view()}`)
    for (let step = 0; step < 3; step += 1) {
      narrow.vt.sendInput(`\x1b[<65;5;${contentTop + 1}M`)
      await narrow.vt.waitForRender()
    }
    const scrolled = narrow.view()
    assert.match(scrolled, /> Search Billing/u, `the list really scrolled to the later row:\n${scrolled}`)
    assert.match(scrolled, /Search Billing/u)
  } finally {
    narrow.dispose()
  }
  // 80×10: the stacked medium layout with a 2-row list viewport.
  const stacked = setup({ columns: 80, rows: 10 })
  try {
    await openWebPage(stacked)
    const contentTop = 4 // header + metadata + rule + pane header
    for (let step = 0; step < 3; step += 1) {
      stacked.vt.sendInput(`\x1b[<65;5;${contentTop + 1}M`)
      await stacked.vt.waitForRender()
    }
    const scrolled = stacked.view()
    assert.match(scrolled, /> Share Original Question/u, `the stacked list scrolled to row 3:\n${scrolled}`)
    assert.match(scrolled, /Search API Result Count/u, 'the scrolled window really moved')
  } finally {
    stacked.dispose()
  }
})

test('a resize that crops the highlighted candidate removes the Confirm [Enter] affordance', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 2) // count Detail
  await key(h, DOWN) // 10 -> 20
  assert.match(h.view(), /Confirm \[Enter\]/u)
  h.vt.resize(120, 3)
  await h.vt.waitForRender()
  const cropped = h.view()
  assert.doesNotMatch(cropped, /Confirm \[Enter\]/u, `a cropped candidate offers no Confirm:\n${cropped}`)
  await key(h, ENTER)
  assert.deepEqual(h.writes, [], 'Enter on an invisible candidate dispatches nothing')
  h.vt.resize(120, 40)
  await h.vt.waitForRender()
  assert.match(h.view(), /Confirm \[Enter\].*Back \[Esc\]/u, 'the restored frame advertises the Confirm again')
  await key(h, ENTER)
  await settlePainted(h, 'the confirmed count write', frame => frame.includes('Saved'))
  assert.deepEqual(h.writes, ['count:20'])
})

test('a list wheel re-anchors the Detail on the NEW row authoritative candidates', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0) // provider Detail keeps the keyboard
  await chooseCandidate(h, 2) // DeepSeek Search API highlighted, not confirmed
  assert.match(h.view(), /› DeepSeek Search API/u)
  // The REAL Web List column of the workbench (the rail is left of it). The
  // wheel moves the list SELECTION while the Detail keeps the keyboard.
  const listCell = paintedWordCell(h, 'Web Search Provider')
  h.vt.sendInput(`\x1b[<65;${listCell.column + 1};${listCell.row + 1}M`)
  await h.vt.waitForRender()
  const after = h.view()
  assert.match(after, /Current: HTTP/u, 'the Detail followed the scrolled row')
  assert.match(after, /› HTTP \[current\] · deployment default/u,
    `the NEW row's current candidate is highlighted, never the stale index:\n${after}`)
  assert.doesNotMatch(after, /› DeepSeek Fetch API/u)
  // Enter confirms the NEW row's CURRENT value (already-current → zero writes).
  await key(h, ENTER)
  await settlePainted(h, 'the already-current confirmation to settle', frame => !frame.includes('Saving…'))
  assert.deepEqual(h.writes, [], 'the wheel-selected row never confirms the previous row candidate')

  // The credential row's action cursor converges the same way.
  await key(h, ESC) // Detail -> list
  await pageListSelect(h, 8)
  await key(h, ENTER) // credential Detail
  await key(h, DOWN) // Configure -> Clear
  assert.match(h.view(), /› Clear in Models…/u)
  h.vt.sendInput(`\x1b[<64;${listCell.column + 1};${listCell.row + 1}M`) // wheel up -> the billing row
  await h.vt.waitForRender()
  h.vt.sendInput(`\x1b[<65;${listCell.column + 1};${listCell.row + 1}M`) // wheel down -> credential row again
  await h.vt.waitForRender()
  const credential = h.view()
  assert.match(credential, /› Configure in Models…/u,
    `the credential cursor re-anchors on the first selectable action:\n${credential}`)
  assert.doesNotMatch(credential, /› Clear in Models…/u)
})

test('a dispatched choice write never advertises Confirm [Enter] while it is saving', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  const release = h.holdNextWrite()
  t.onTestFinished(release)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  const saving = h.view()
  assert.match(saving, /Saving…/u, `the in-flight state is painted:\n${saving}`)
  assert.doesNotMatch(saving, /Confirm \[Enter\]/u, `no Confirm is advertised while saving:\n${saving}`)
  await key(h, ENTER) // must not dispatch a second intent
  release()
  await awaitWriteSettlement(h, 'search:deepseek-search-api', mark)
  assert.equal(h.writes.length, 1, 'Enter while saving dispatched nothing')
  assert.match(h.view(), /Saved/u)
  await settlePainted(h, 'the settled bar', frame => frame.includes('Confirm [Enter]'))
  assert.deepEqual(h.writes, ['search:deepseek-search-api'])
})

test('an Enter on a credential action invalidated by a fresh read is refused and repaints first', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 8)
  await key(h, ENTER) // credential Detail
  await key(h, DOWN) // Configure -> Clear
  assert.match(h.view(), /› Clear in Models…/u)
  // An EXTERNAL clear lands; the read settles, but the render timer has not
  // painted a new frame yet (the exact stale-paint window).
  h.store.web.credential = { configured: false }
  const settledBefore = h.settledReadCount()
  h.vt.sendInput('r') // start the authoritative read WITHOUT waiting for a paint
  await settleReadsWithoutRender(h, settledBefore + 1, 'the fresh credential read')
  assert.match(h.view(), /› Clear in Models…/u, 'the painted frame still shows the old action')
  // Enter targets the STALE painted Clear: it must NOT silently run Configure.
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.doesNotMatch(h.view(), /Settings · Models/u, 'the stale action never routes')
  assert.match(h.view(), /State: Not configured/u, 'the refused gesture repaints the fresh facts')
  assert.match(h.view(), /› Configure in Models…/u, 'the reconciled action is selected for the NEXT gesture')
  // The next Enter acts on what is now really painted.
  await key(h, ENTER)
  await settlePainted(h, 'the Models route after the repaint', frame => frame.includes('Settings · Models'))
  assert.match(h.view(), /DEEPSEEK_API_KEY/u)
})

test('a Detail scroll projection cannot advance the painted action before the frame', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 8)
  await key(h, ENTER)
  await key(h, DOWN) // cursor on Clear, painted
  h.store.web.credential = { configured: false }
  const settledBefore = h.settledReadCount()
  h.vt.sendInput('r')
  await settleReadsWithoutRender(h, settledBefore + 1, 'the fresh credential read')
  assert.match(h.view(), /› Clear in Models…/u, 'the frame still paints Clear')
  // A Detail scroll runs detailProjection()/credentialDetail() BEFORE any paint;
  // that input-path projection must not advance the painted action identity.
  h.vt.sendInput('\x1b[6~')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.doesNotMatch(h.view(), /Settings · Models/u,
    'a projection-only reconcile never lets Enter route to a different action')
  assert.match(h.view(), /› Configure in Models…/u, 'the repaint shows the reconciled action')
  await key(h, ENTER)
  await settlePainted(h, 'the Models route after the repaint', frame => frame.includes('Settings · Models'))
})

test('a list frame cannot retain the credential action a previous Detail painted', async t => {
  const h = setup({ columns: 44, rows: 20 }) // narrow: the list frame paints no Detail at all
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 8)
  await key(h, ENTER) // credential Detail, Configure painted
  assert.match(h.view(), /› Configure in Models…/u)
  await key(h, ESC) // back to the list; this frame paints NO credential action
  assert.doesNotMatch(h.view(), /Configure in Models…/u)
  // Re-open the Detail and press Enter BEFORE its first frame: the marker from
  // the earlier Detail must not survive the list frame it was replaced by.
  h.vt.sendInput('\r') // reopen the Detail (openSelectedRow; no paint yet)
  h.vt.sendInput('\r') // Enter before the newly opened Detail is painted
  await h.vt.waitForRender()
  assert.doesNotMatch(h.view(), /Settings · Models/u, 'an unpainted Detail action is never activated')
  assert.match(h.view(), /› Configure in Models…/u, 'the Detail paints its own cursor before any activation')
  await key(h, ENTER)
  await settlePainted(h, 'the Models route after the Detail painted', frame => frame.includes('Settings · Models'))
  assert.match(h.view(), /DEEPSEEK_API_KEY/u)
})

test('a mouse click on a credential action invalidated by a fresh read is refused', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 8)
  await key(h, ENTER)
  await key(h, DOWN) // cursor on Clear
  const clear = paintedWordCell(h, 'Clear in Models…')
  h.store.web.credential = { configured: false }
  const settledBefore = h.settledReadCount()
  h.vt.sendInput('r')
  await settleReadsWithoutRender(h, settledBefore + 1, 'the fresh credential read')
  // Press AND release on the PAINTED Clear target BEFORE any render: the click
  // must not redirect onto the reconciled Configure.
  h.vt.sendInput(`\x1b[<0;${clear.column + 1};${clear.row + 1}M`)
  h.vt.sendInput(`\x1b[<0;${clear.column + 1};${clear.row + 1}m`)
  await h.vt.waitForRender()
  assert.doesNotMatch(h.view(), /Settings · Models/u, 'the stale mouse target never routes')
  assert.match(h.view(), /› Configure in Models…/u, 'the repaint shows the reconciled cursor')
})

test('a long custom provider id is wholly readable in the scrollable Detail', async t => {
  const longId = `acme-${'x'.repeat(220)}-TAIL-ID`
  const h = setup({ columns: 44, rows: 8, searchProvider: longId })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0) // the provider Detail (narrow, 4 body rows)
  // The anchor reveals the CURRENT (Automatic) option, so the FIRST viewport may
  // start inside the long id; both the head and the tail must stay reachable.
  let head = h.view()
  for (let step = 0; step < 4 && !head.includes('acme-'); step += 1) {
    await key(h, '\x1b[5~') // PgUp
    head = h.view()
  }
  assert.match(head, /acme-/u, `the custom id head is reachable:\n${head}`)
  let scrolled = h.view()
  for (let step = 0; step < 8 && !scrolled.includes('TAIL-ID'); step += 1) {
    await key(h, '\x1b[6~')
    scrolled = h.view()
  }
  assert.match(scrolled, /TAIL-ID/u, `the whole custom id is readable after scrolling:\n${scrolled}`)
  for (const line of h.view().split('\n')) assert.ok(visibleWidth(line) <= 44)
})

test('a long CJK custom provider id wraps cell-safely and stays wholly readable', async t => {
  const longId = `搜索-${'提供方'.repeat(40)}-尾部标记`
  const h = setup({ columns: 44, rows: 20, searchProvider: longId })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  let frame = h.view()
  for (let step = 0; step < 4 && !frame.includes('尾部标记'); step += 1) {
    await key(h, '\x1b[6~')
    frame = h.view()
  }
  assert.match(frame, /尾部标记/u, `the CJK id tail is reachable:\n${frame}`)
  for (const line of h.view().split('\n')) assert.ok(visibleWidth(line) <= 44)
})

test('a long Host failure reason is wholly readable in the Detail', async t => {
  const longReason = `mutate rejected ${'r'.repeat(600)} REASON-TAIL`
  const h = setup({ columns: 80, rows: 24 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  h.store.failNext = longReason
  await chooseCandidate(h, 2)
  await key(h, ENTER)
  await settlePainted(h, 'the long refused verdict', frame => frame.includes('Could not save'))
  let frame = h.view()
  for (let step = 0; step < 6 && !frame.includes('REASON-TAIL'); step += 1) {
    await key(h, '\x1b[6~')
    frame = h.view()
  }
  assert.match(frame, /REASON-TAIL/u, `the whole failure reason is reachable:\n${frame}`)
  assert.match(frame, /Could not save/u)
})

// ── D3-2: the page states the real rc.5 facts ──────────────────────────────

test('the page states the automatic routing facts, billing and read-only overrides', async t => {
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  const compact = (): string => h.view().replace(/[\u2500-\u257f│]/gu, ' ').replace(/\s+/gu, ' ')
  const detail = (): string => detailPaneText(h.vt)
  assert.match(compact(), /a Messages plan does not guarantee coverage/u)
  assert.match(compact(), /No write happens without an explicit Enter/u)
  // The Share Original Question row states the packed ON default and the exact
  // payload boundary (not the full history/system prompt). The two-column
  // frame interleaves list rows with the wrapped Detail column, so the long
  // boundary sentence is asserted in its wrapped fragments.
  await pageListSelect(h, 3)
  assert.match(compact(), /Current: on/u)
  assert.match(detail(), /packed default for the DeepSeek Search API/u)
  assert.match(detail(), /up to 128 characters of the/u)
  assert.match(detail(), /triggering human question as ori_question/u)
  assert.match(detail(), /never the full history or the system prompt/u)
  // The Search provider row states the rc.5 AUTOMATIC routing rule (DeepSeek
  // models take the server-side search, other routes prefer the billed Search
  // API) and that an explicit selection always overrides the automatic routing;
  // it never claims a fixed official default.
  await pageListSelect(h, 0)
  assert.match(detail(), /routes AUTOMATICALLY/u)
  assert.match(detail(), /DeepSeek server-side search \(no per-search charge\)/u)
  assert.match(detail(), /billed per Search API call/u)
  assert.match(detail(), /An explicit USER selection always overrides the automatic routing/u)
  assert.doesNotMatch(detail(), /official default is the/u)
  // The Search billing row states the three explicit modes' credential claims
  // and the per-call billing fact; Automatic is a persisted choice, not a reset.
  await pageListSelect(h, 4)
  assert.match(detail(), /Current: Automatic/u)
  assert.match(detail(), /follows the credential the CURRENT conversation's DeepSeek route selects/u)
  assert.match(detail(), /Account uses only the signed-in account/u)
  assert.match(detail(), /API key uses only the DEEPSEEK_API_KEY credential/u)
  assert.match(detail(), /billed separately per call/u)
  assert.match(detail(), /Automatic is NOT a reset of an override/u)
  // The read-only Search override row: the unset fact names the conversation
  // route (never a fabricated fixed URL) and the legacy keys are stated inert.
  await pageListSelect(h, 6)
  assert.match(detail(), /Current: Host YAML: not set — follows current conversation's DeepSeek route/u)
  assert.match(detail(), /Legacy web-deepseek-api\.baseURL\/apiKeyEnv\/apiKey no longer control Search\/Fetch/u)
  assert.match(detail(), /no automatic conversion/u)
  assert.match(detail(), /read-only here, Enter never opens/u)
  // An OVERRIDE-bearing capability shows its fields (masked URL/env NAME, no
  // secret) and states that the override owns the configuration over the
  // billing row. The URL carries userinfo ON PURPOSE: the painted fact must
  // mask it (and any query/fragment) instead of exposing the credential.
  const overrideGeneration = {}
  const overrideFacts = (): WebSettingsFacts => ({
    kind: 'ready',
    settings: {
      searchProvider: 'deepseek-search-api',
      fetchProvider: 'http',
      providerSelection: providerLayers({ searchBase: 'deepseek-search-api', fetchBase: 'http' }),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: {
        searchBaseURL: 'https://alice:p1@p2@search.example.test/v1?token=x',
        searchApiKeyEnv: 'SEARCH_API_KEY_ENV',
      },
      credential: { configured: true, source: 'file' },
      authority: { generation: overrideGeneration, webRevision: 1, apiRevision: 1 },
    },
  })
  const overridden = new WebSettingsPage({
    readFacts: overrideFacts,
    writableRefusal: () => undefined,
    credentialAvailable: () => true,
    commit: async () => assert.fail('the overridden Billing row must not commit'),
    refresh: () => {},
    navigateToModels: () => {},
    requestRender: () => {},
    run: () => assert.fail('the overridden Billing row must not schedule a write'),
    done: () => {},
  })
  overridden.focused = true
  try {
    overridden.setMaxRows(24)
    overridden.render(140)
    overridden.handleInput('\x1b[H')
    for (let step = 0; step < 4; step += 1) overridden.handleInput('\x1b[B')
    overridden.handleInput('\r') // open the Search billing Detail
    const billingFrame = stripTerminalSequences(overridden.render(140).join('\n'))
    assert.match(billingFrame, /Overridden by Host YAML \(stored: Automatic\)/u,
      `the overridden billing row states the override and its stored mode:\n${billingFrame}`)
    assert.match(billingFrame, /the advanced searchBaseURL and searchApiKeyEnv\s+field\(s\) own this capability/u)
    assert.match(billingFrame, /searchBaseURL=https:\/\/\*\*\*@search\.example\.test\/v1/u,
      'the Billing Detail paints the MASKED override URL (userinfo/query never)')
    assert.match(billingFrame, /searchApiKeyEnv=SEARCH_API_KEY_ENV/u,
      'the override env NAME is allowed as a fact')
    assert.doesNotMatch(billingFrame, /secret|user:|token=/u,
      `no credential material is painted on the billing Detail:\n${billingFrame}`)
    assert.doesNotMatch(billingFrame, /Confirm \[Enter\]/u,
      'an overridden billing row offers no Confirm affordance')
    overridden.handleInput('\r') // Enter with no candidate: zero writes
    // The Search override row itself paints the masked fields read-only.
    overridden.handleInput('\x1b')
    for (let step = 0; step < 2; step += 1) overridden.handleInput('\x1b[B')
    overridden.handleInput('\r')
    const advancedFrame = stripTerminalSequences(overridden.render(140).join('\n'))
    assert.match(advancedFrame, /Current: Host YAML: searchBaseURL=https:\/\/\*\*\*@search\.example\.test\/v1/u)
    assert.match(advancedFrame, /searchApiKeyEnv=SEARCH_API_KEY_ENV/u)
    assert.doesNotMatch(advancedFrame, /alice|p1|p2|token=/u,
      'multiple userinfo @ characters and query never survive the page')
    assert.doesNotMatch(advancedFrame, /secret|user:|token=/u, 'no credential material is ever painted')
  } finally {
    overridden.dispose()
  }
})

test('the page bar publishes the complete Esc span in its OWN content columns', () => {
  const facts: WebSettingsFacts = {
    kind: 'ready',
    settings: {
      searchProvider: 'deepseek-official',
      fetchProvider: 'http',
      providerSelection: providerLayers({ searchBase: 'deepseek-official', fetchBase: 'http' }),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: {},
      credential: { configured: true, source: 'file' },
      authority: { generation: {}, webRevision: 1, apiRevision: 1 },
    },
  }
  const page = new WebSettingsPage({
    readFacts: () => facts,
    writableRefusal: () => undefined,
    credentialAvailable: () => true,
    commit: async () => ({ kind: 'verified', actual: '10' }),
    refresh: () => {},
    navigateToModels: () => {},
    requestRender: () => {},
    run: () => {},
    done: () => {},
  })
  try {
    // Before ANY paint there is no frame to describe.
    assert.equal(page.paintedEscapeSpan(), undefined)
    assert.deepEqual(page.paintedBarSpans(), [], 'no delegated span exists before the first paint')
    page.focused = true
    page.setMaxRows(20)
    // Paint the frame FIRST: the span always describes the last completed paint.
    const bar = (): string => stripTerminalSequences(page.render(80).at(-1)!)
    const expectVerb = (verb: string): void => {
      const painted = bar()
      const span = page.paintedEscapeSpan()
      assert.ok(span !== undefined, `the ${verb} affordance is complete`)
      assert.equal(painted.slice(span.startCol, span.endCol), `${verb} [Esc]`,
        `the span covers exactly the plain ${verb} token`)
      assert.equal(span.endCol - span.startCol, visibleWidth(`${verb} [Esc]`),
        'painting the affordance never changes its visible width')
    }
    const confirmSpan = (): { readonly startCol: number; readonly endCol: number } | undefined =>
      page.paintedBarSpans().find(span => span.id === 'web:confirm')
    const expectConfirm = (): void => {
      const painted = bar()
      const span = confirmSpan()
      assert.ok(span !== undefined, 'the Detail publishes the delegated Confirm')
      assert.equal(painted.slice(span.startCol, span.endCol), 'Confirm [Enter]',
        'the delegated span covers exactly the plain confirm verb')
      assert.equal(span.endCol - span.startCol, visibleWidth('Confirm [Enter]'))
    }

    // List region: Esc returns to the Tools rows (the affordance names that Back)
    // and NO confirm target is painted.
    expectVerb('Back')
    assert.equal(confirmSpan(), undefined, 'a list frame publishes no Confirm')
    // Detail region: Esc returns to the page list. The region/row transition
    // changes the page's OWN gesture identity even when the bar verb repeats.
    const listIdentity = page.gestureIdentity()
    page.handleInput('\r')
    expectVerb('Back')
    expectConfirm()
    assert.notEqual(page.gestureIdentity(), listIdentity,
      'opening the detail changes the page gesture identity')
    // 20 columns cannot fit `Confirm [Enter] · Back [Esc]` whole: the commit
    // verb is dropped, never truncated, and the Esc affordance survives.
    page.render(20)
    assert.equal(confirmSpan(), undefined, 'a width that cannot fit the whole verb publishes no Confirm')
    assert.ok(page.paintedEscapeSpan() !== undefined, 'the Esc affordance survives the drop')
    page.handleInput('\x1b')
    expectVerb('Back')

    // No wording fits at all: the bar is empty and carries no geometry.
    page.render(8)
    assert.equal(page.paintedEscapeSpan(), undefined, 'a dropped wording advertises no Esc')
    assert.equal(confirmSpan(), undefined, 'a dropped wording advertises no Confirm')
  } finally {
    page.dispose()
  }
})

test('the delegated Confirm re-proves the LIVE authority and revokes a stale gesture', async () => {
  let facts: WebSettingsFacts = {
    kind: 'ready',
    settings: {
      searchProvider: 'deepseek-official',
      fetchProvider: 'http',
      providerSelection: providerLayers({ searchBase: 'deepseek-official', fetchBase: 'http' }),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: {},
      credential: { configured: true, source: 'file' },
      authority: { generation: {}, webRevision: 1, apiRevision: 1 },
    },
  }
  const commits: string[] = []
  const page = new WebSettingsPage({
    readFacts: () => facts,
    writableRefusal: () => undefined,
    credentialAvailable: () => true,
    commit: async request => {
      commits.push(`${request.rowId}:${request.kind}`)
      return { kind: "verified", actual: request.rowId }
    },
    refresh: () => {},
    navigateToModels: () => {},
    requestRender: () => {},
    run: (_label, task) => { void task() },
    done: () => {},
  })
  const drainCommitSettlement = async (): Promise<void> => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
  }
  try {
    page.focused = true
    page.setMaxRows(20)
    page.render(140) // list
    page.handleInput('\r') // the provider Detail
    page.render(140)
    assert.ok(page.paintedBarSpans().some(span => span.id === 'web:confirm'),
      'precondition — the Detail publishes Confirm')
    // The live candidate the authority holds is already current; confirming it
    // still joins the command owner's FIFO exactly once.
    page.activateBarSpan('web:confirm')
    await drainCommitSettlement()
    assert.equal(commits.length, 1, 'the delegated Confirm runs the original confirmSelected sink exactly once')
    assert.match(commits[0]!, /^web-search-provider:/u, 'the provider row confirmed its typed intent')
    assert.match(commits[0]!, /provider-(select|restore)/u, 'the typed decision is not a bare provider id')
    // A DISPATCHED write owns the row: the same target cannot enqueue a second
    // intent while the phase is saving.
    page.activateBarSpan('web:confirm')
    await drainCommitSettlement()
    assert.equal(commits.length, 1, 'no second intent is enqueued while saving')

    // The authority becomes pending WITHOUT any page state change: the painted
    // snapshot is no longer a commit base.
    page.render(140)
    const before = page.gestureIdentity()
    facts = { kind: 'pending' }
    assert.equal(page.gestureIdentity(), before, 'precondition — the page identity is unchanged')
    page.activateBarSpan('web:confirm')
    await drainCommitSettlement()
    assert.equal(commits.length, 1, 'a pending authority dispatches nothing')

    // An externally CUSTOM route removes every official candidate.
    facts = {
      kind: 'ready',
      settings: {
        searchProvider: 'custom-route',
        fetchProvider: 'http',
        providerSelection: providerLayers({ searchBase: 'custom-route', fetchBase: 'http' }),
        api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
        advanced: {},
        credential: { configured: true, source: 'file' },
        authority: { generation: {}, webRevision: 1, apiRevision: 1 },
      },
    }
    page.activateBarSpan('web:confirm')
    await drainCommitSettlement()
    assert.equal(commits.length, 1, 'a custom route dispatches nothing')

    // A wheel starts a new semantic frame even when it scrolls nothing.
    page.activateBarSpan('web:confirm')
    await drainCommitSettlement()
    assert.equal(commits.length, 1, 'a stale target stays inert')
    page.handleMouse({
      type: 'wheel', button: 'none', x: 1, y: 1, screenX: 1, screenY: 1,
      width: 140, height: 20, shift: false, alt: false, ctrl: false, wheelDelta: 1,
    })
    page.activateBarSpan('web:confirm')
    await drainCommitSettlement()
    assert.equal(commits.length, 1, 'a wheel revokes the pending Confirm target')
  } finally {
    page.dispose()
  }
  page.activateBarSpan('web:confirm')
  await drainCommitSettlement()
  assert.equal(commits.length, 1, 'a disposed page dispatches nothing')
})

test('a wide Detail whose candidate is cropped by a long verdict publishes no Confirm target', async () => {
  // width 100 = wide layout: the Detail column is 57 cells while the bar's
  // projection used to wrap at the full 100. A 200-cell verdict therefore
  // cropped the highlighted candidate in the REAL Detail pane while the
  // full-width projection still called it visible.
  const longReason = 'x'.repeat(200)
  const facts: WebSettingsFacts = {
    kind: 'ready',
    settings: {
      searchProvider: 'deepseek-official',
      fetchProvider: 'http',
      providerSelection: providerLayers({ searchBase: 'deepseek-official', fetchBase: 'http' }),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: {},
      credential: { configured: true, source: 'file' },
      authority: { generation: {}, webRevision: 1, apiRevision: 1 },
    },
  }
  const commits: string[] = []
  const page = new WebSettingsPage({
    readFacts: () => facts,
    writableRefusal: () => undefined,
    credentialAvailable: () => true,
    commit: async request => {
      commits.push(`${request.rowId}:${request.kind}`)
      return { kind: "not-saved", reason: longReason }
    },
    refresh: () => {},
    navigateToModels: () => {},
    requestRender: () => {},
    run: (_label, task) => { void task() },
    done: () => {},
  })
  const drainVerdict = async (): Promise<void> => {
    for (let index = 0; index < 40; index += 1) await Promise.resolve()
  }
  try {
    page.focused = true
    page.setWebWorkbenchGrant({ width: 100, rows: 7, barWidth: 100, allowDual: true })
    page.render(100)
    page.handleInput('\r') // the provider Detail
    page.render(100)
    page.handleInput('\x1b[B') // highlight DeepSeek Search API
    page.render(100)
    page.handleInput('\r') // one dispatched write returns the long not-saved verdict
    await drainVerdict()
    const cropped = stripTerminalSequences(page.render(100).join('\n'))
    assert.match(cropped, /Could not save/u)
    assert.doesNotMatch(cropped, /Confirm \[Enter\]/u,
      'a candidate the REAL Detail pane cropped must not advertise a Confirm')
    assert.equal(page.paintedBarSpans().find(span => span.id === 'web:confirm'), undefined,
      'a cropped candidate publishes no delegated Confirm span')
    page.activateBarSpan('web:confirm')
    await drainVerdict()
    assert.equal(commits.length, 1, 'only the keyboard dispatch is a commit; the absent span dispatches nothing')
    assert.match(commits[0]!, /^web-search-provider:/u, 'the keyboard dispatch carried the typed provider intent')
    // The same state at a roomy grant really paints the candidate and restores
    // the delegated target; the positive control proves the probe was not
    // vacuous.
    page.focused = true
    page.setWebWorkbenchGrant({ width: 100, rows: 19, barWidth: 100, allowDual: true })
    const roomy = stripTerminalSequences(page.render(100).join('\n'))
    assert.match(roomy, /Confirm \[Enter\]/u)
    assert.ok(page.paintedBarSpans().some(span => span.id === 'web:confirm'))
    page.activateBarSpan('web:confirm')
    await drainVerdict()
    assert.equal(commits.length, 2, 'the roomy frame publishes an executable delegated target')
  } finally {
    page.dispose()
  }
})

test('a wide Detail wheel onto the candidate row keeps the bar and the activation on one projection', async () => {
  // Same root cause as the cropped-Confirm case, but through the INPUT paths:
  // the bar projects at the real detail width, so the scroll/activation
  // projections must use that same width or the painted Confirm and the
  // activation disagree about where the candidate line really is.
  const longReason = 'x'.repeat(200)
  const facts: WebSettingsFacts = {
    kind: 'ready',
    settings: {
      searchProvider: 'deepseek-official',
      fetchProvider: 'http',
      providerSelection: providerLayers({ searchBase: 'deepseek-official', fetchBase: 'http' }),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: {},
      credential: { configured: true, source: 'file' },
      authority: { generation: {}, webRevision: 1, apiRevision: 1 },
    },
  }
  const commits: string[] = []
  const page = new WebSettingsPage({
    readFacts: () => facts,
    writableRefusal: () => undefined,
    credentialAvailable: () => true,
    commit: async request => {
      commits.push(`${request.rowId}:${request.kind}`)
      return { kind: "not-saved", reason: longReason }
    },
    refresh: () => {},
    navigateToModels: () => {},
    requestRender: () => {},
    run: (_label, task) => { void task() },
    done: () => {},
  })
  const drainVerdict = async (): Promise<void> => {
    for (let index = 0; index < 40; index += 1) await Promise.resolve()
  }
  try {
    page.focused = true
    page.setWebWorkbenchGrant({ width: 100, rows: 5, barWidth: 100, allowDual: true }) // the wide Detail column is 57 cells
    page.render(100)
    page.handleInput('\r') // provider Detail
    page.render(100)
    page.handleInput('\x1b[B') // highlight DeepSeek Search API
    page.render(100)
    page.handleInput('\r') // one dispatched write returns the long not-saved verdict
    await drainVerdict()
    page.handleInput('\x1b[6~') // PgDn once (a full Detail page)
    page.render(100)
    for (let step = 0; step < 2; step += 1) {
      // Wheel inside the Detail column (x = 45 is past the 41-cell List + gutter).
      page.handleMouse({
        type: 'wheel', button: 'none', x: 45, y: 1, screenX: 45, screenY: 1,
        width: 100, height: 6, shift: false, alt: false, ctrl: false, wheelDelta: 1,
      })
      page.render(100)
    }
    const internals = page as unknown as { detailOffset: number }
    assert.equal(internals.detailOffset, 7, 'precondition — the Detail is scrolled onto the candidate row')
    const frame = stripTerminalSequences(page.render(100).join('\n'))
    assert.match(frame, /Confirm \[Enter\]/u, 'the candidate row really owns the first painted Detail row')
    assert.ok(page.paintedBarSpans().some(span => span.id === 'web:confirm'))
    page.activateBarSpan('web:confirm')
    await drainVerdict()
    assert.equal(commits.length, 2,
      'the activation uses the SAME real detail projection the bar painted')
  } finally {
    page.dispose()
  }
})

test('Billing rows are Not selected and inert when their API provider is not the current route', async () => {
  const generation = {}
  const facts = (): WebSettingsFacts => ({
    kind: 'ready',
    settings: {
      searchProvider: 'deepseek-official',
      fetchProvider: 'http',
      providerSelection: providerLayers({ searchBase: 'deepseek-official', fetchBase: 'http' }),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: {},
      credential: { configured: false },
      authority: { generation, webRevision: 1, apiRevision: 1 },
    },
  })
  const page = new WebSettingsPage({
    readFacts: facts,
    writableRefusal: () => undefined,
    credentialAvailable: () => false,
    commit: async () => assert.fail('the non-API Billing row must not commit'),
    refresh: () => {},
    navigateToModels: () => {},
    requestRender: () => {},
    run: () => assert.fail('the non-API Billing row must not schedule a write'),
    done: () => {},
  })
  try {
    page.focused = true
    page.setMaxRows(24)
    page.render(140)
    // Rows: search provider, fetch provider, count, question, search billing.
    page.handleInput('\x1b[H')
    for (let step = 0; step < 4; step += 1) page.handleInput('\x1b[B')
    page.handleInput('\r')
    const search = stripTerminalSequences(page.render(140).join('\n'))
    assert.match(search, /Current: Not selected/u)
    assert.match(search, /EDITABLE HERE/u)
    assert.match(search, /may still execute the Search API for other models' requests/u,
      'the inert row explains the Automatic routing without claiming a fixed route')
    assert.doesNotMatch(search, /Automatic · follows/u,
      'a non-API Search route never paints the billing credential claim')
    assert.doesNotMatch(search, /Confirm \[Enter\]/u)
    page.handleInput('\r')
    // Back to the list, then the Fetch Billing row (HTTP is not the API route).
    page.handleInput('\x1b')
    page.handleInput('\x1b[B')
    page.handleInput('\r')
    const fetch = stripTerminalSequences(page.render(140).join('\n'))
    assert.match(fetch, /Current: Not selected/u)
    assert.match(fetch, /EDITABLE HERE/u)
    assert.doesNotMatch(fetch, /Confirm \[Enter\]/u)
    page.handleInput('\r')
  } finally {
    page.dispose()
  }
})

test('Host override values are terminal-sanitized before the Configured override line', async () => {
  const hostileUrl = 'https://user:secret@search.example.test/v1\x1b[5;5H\x1b]0;pwn-title\x07\r\nnext'
  const hostileEnv = 'SEARCH_ENV\x1b[5;5H\x1b]0;env-title\x07'
  const facts = (): WebSettingsFacts => ({
    kind: 'ready',
    settings: {
      searchProvider: 'deepseek-search-api',
      fetchProvider: 'deepseek-fetch-api',
      providerSelection: providerLayers({ searchBase: 'deepseek-search-api', fetchBase: 'http' }),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: { searchBaseURL: hostileUrl, searchApiKeyEnv: hostileEnv },
      credential: { configured: true, source: 'file' },
      authority: { generation: {}, webRevision: 1, apiRevision: 1 },
    },
  })
  const page = new WebSettingsPage({
    readFacts: facts,
    writableRefusal: () => undefined,
    credentialAvailable: () => true,
    commit: async () => ({ kind: 'verified', actual: '10' }),
    refresh: () => {},
    navigateToModels: () => {},
    requestRender: () => {},
    run: () => {},
    done: () => {},
  })
  try {
    page.focused = true
    page.setMaxRows(24)
    page.render(140)
    page.handleInput('\x1b[H')
    for (let step = 0; step < 4; step += 1) page.handleInput('\x1b[B')
    page.handleInput('\r')
    const raw = page.render(140).join('\n')
    // An unparseable URL is reported only as configured (never echoed); the
    // Host-origin values never carry terminal control sequences or row breaks
    // into the rendered frame.
    assert.ok(raw.includes('configured URL unavailable'), 'the unparseable URL is reported as configured only')
    assert.equal(raw.includes('\x1b[5;5H'), false, 'ANSI cursor controls are stripped')
    assert.equal(raw.includes('\x1b]0;'), false, 'OSC title controls are stripped')
    assert.equal(raw.includes('pwn-title'), false, 'OSC payload never reaches the terminal')
    assert.equal(raw.includes('\r'), false, 'raw carriage returns never reach a physical row')
    assert.equal(raw.includes('SEARCH_ENV'), true, 'the environment NAME remains visible')
  } finally {
    page.dispose()
  }
})

// ── C2: the delegated mouse Confirm through the real command owner ────────

/** One native SGR left-button press/release pair (1-based terminal cells). */
function pointerClick(h: Harness, row: number, column: number): void {
  h.vt.sendInput(`\x1b[<0;${column + 1};${row + 1}M`)
  h.vt.sendInput(`\x1b[<0;${column + 1};${row + 1}m`)
}

/** The painted (row, cell) of the LAST line containing `word`. */
function paintedWordCell(h: Harness, word: string): { readonly row: number; readonly column: number } {
  const lines = h.view().split('\n')
  const row = lines.findLastIndex(line => line.includes(word))
  assert.ok(row >= 0, `${word} is not painted:\n${h.view()}`)
  const column = lines[row]!.indexOf(word)
  assert.ok(column >= 0, `${word} has no painted column`)
  return { row, column }
}

/**
 * Wait out the alt screen's DOUBLE_CLICK window before the next gesture on the
 * same painted word: a fast repeat reads as a word-selection double click, not
 * a second disclosure (the fork's REAL 500ms contract, not a blind wait).
 */
async function settlePointerClick(h: Harness): Promise<void> {
  // The fork's real DOUBLE_CLICK window contract (500 ms), not an async guess:
  await new Promise<void>(resolve => setTimeout(resolve, 550))
  await h.vt.waitForRender()
}

test('a delegated mouse Confirm is the ONE write through the existing Web FIFO', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2) // server-side -> DeepSeek Search API (draft only)
  assert.deepEqual(h.writes, [], 'moving the draft writes nothing')
  const mark = settledWritesMark(h)
  const point = paintedWordCell(h, 'Confirm [Enter]')
  pointerClick(h, point.row, point.column + 1)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', mark)
  await settlePainted(h, 'the verified provider Detail', frame =>
    frame.includes('Current: DeepSeek Search API') && frame.includes('Saved'))
  assert.deepEqual(h.writes, ['search:deepseek-search-api'], 'exactly ONE official setter')
  assert.deepEqual(h.log, ['begin:search:deepseek-search-api', 'search:deepseek-search-api'],
    'the click joined the ONE existing command-owner FIFO')
  assert.equal(h.maxConcurrentWrites(), 1)
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api')
})

test('a Host read between the Confirm press and release writes nothing', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const point = paintedWordCell(h, 'Confirm [Enter]')
  h.vt.sendInput(`\x1b[<0;${point.column + 1};${point.row + 1}M`)
  // A Host refresh between the press and the release makes the authority
  // pending (and starts a new child semantic frame): the release must write
  // nothing against the pre-refresh snapshot.
  const releaseRead = h.holdAllReads()
  await key(h, 'r')
  h.vt.sendInput(`\x1b[<0;${point.column + 1};${point.row + 1}m`)
  await h.vt.waitForRender()
  assert.deepEqual(h.writes, [], 'the stale release never dispatches a write')
  releaseRead()
  await settlePainted(h, 'the refreshed Detail', frame =>
    frame.includes('Confirm [Enter]') && !frame.includes('Loading…'))
  // A fresh complete gesture writes exactly once.
  await settlePointerClick(h)
  const mark = settledWritesMark(h)
  const fresh = paintedWordCell(h, 'Confirm [Enter]')
  pointerClick(h, fresh.row, fresh.column + 1)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', mark)
  assert.deepEqual(h.writes, ['search:deepseek-search-api'])
})

test('two mouse Confirms join the ONE FIFO and never overlap', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  // Intent A (search provider): its Host setter STARTS and is held in flight.
  const releaseA = h.holdNextWrite()
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const first = paintedWordCell(h, 'Confirm [Enter]')
  pointerClick(h, first.row, first.column + 1)
  await waitForFrame(() => h.view(), () => h.log.includes('begin:search:deepseek-search-api'),
    () => h.vt.waitForRender(), 'the first Host write to start')
  // Intent B (count 10 -> 20) is dispatched while A is still held. It joins the
  // SAME single FIFO, so its Host setter cannot START until A settles; the
  // painted saving phase below proves the second confirm really enqueued an
  // intent (a missing FIFO would start B's setter immediately).
  await webListTop(h)
  await openWebRow(h, 2)
  await chooseCandidate(h, 2) // 5,10,20,50 -> 20
  await settlePainted(h, 'the second row Detail with Confirm', frame => frame.includes('Confirm [Enter]'))
  // The bar cell is unchanged between the two Details: pace the second click
  // past the alt screen's double-click word selection.
  await settlePointerClick(h)
  const markB = settledWritesMark(h)
  const second = paintedWordCell(h, 'Confirm [Enter]')
  pointerClick(h, second.row, second.column + 1)
  await settlePainted(h, 'the queued second intent saving', frame => frame.includes('Saving… · Back [Esc]'))
  assert.deepEqual(h.log, ['begin:search:deepseek-search-api'],
    'the second intent was dispatched by its page but its setter did not start while A was in flight')
  assert.equal(h.settledWrites().length, 0, 'nothing settled while A is held')
  releaseA()
  await awaitWriteSettlement(h, 'count:20', markB)
  assert.deepEqual(h.log, [
    'begin:search:deepseek-search-api',
    'search:deepseek-search-api',
    'begin:count:20',
    'count:20',
  ], 'the second mouse intent does not even START until the first settled')
  assert.equal(h.maxConcurrentWrites(), 1, 'never two Web writes in flight at once')
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api')
  assert.equal(h.store.web.api.count, 20)
})

test('closing the page mid-write keeps the command-owned write settling without a false Saved', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  const release = h.holdNextWrite()
  t.onTestFinished(release)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const mark = settledWritesMark(h)
  await key(h, ENTER) // dispatch the ONE write through the command owner FIFO
  await settlePainted(h, 'the saving phase', frame => frame.includes('Saving…'))
  // Close the whole workspace while the Host write is still in flight.
  await closeWorkspace(h)
  release()
  await awaitWriteSettlement(h, 'search:deepseek-search-api', mark)
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api',
    'the command-owned write still settles after its page was retired')
  assert.doesNotMatch(h.view(), /Saved/u, 'the closed page never repaints a verdict')
})

test('a Saving row refuses the parent rail switch; an explicit Back hides it and the late result never replays', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  const release = h.holdNextWrite()
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await settlePainted(h, 'the saving phase', frame => frame.includes('Saving…'))
  // A real pointer click on another visible category is refused while the row
  // owns a dispatched write: the ONE workbench seat stays exactly where it is.
  const appearance = paintedWordCell(h, 'Appearance')
  pointerClick(h, appearance.row, appearance.column + 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /Settings · Tools · Web Search \/ Fetch/u,
    'a saving row keeps the ONE workbench seat')
  assert.doesNotMatch(h.view(), /Settings · Appearance/u,
    'the parent category click is refused, not applied')
  // The Detail's local Tab return to the list is legal; the list may NOT yield
  // to the rail while the write is in flight.
  await key(h, '\x1b[Z')
  await key(h, '\x1b[Z')
  assert.match(h.view(), /Settings · Tools · Web Search \/ Fetch/u,
    'the saving row never yields the list to the rail')
  // The explicit Back is the documented legal hide; the dispatched write keeps
  // its own command-owner lifetime.
  await key(h, ESC)
  assert.match(h.view(), /Settings · Tools · Rows/u)
  assert.equal(h.store.web.searchProvider, 'deepseek-official', 'the held write has not applied yet')
  assert.equal(h.settledWrites().length, mark, 'nothing settled before the release')
  release()
  await awaitWriteSettlement(h, 'search:deepseek-search-api', mark)
  assert.equal(h.store.web.searchProvider, 'deepseek-search-api',
    'the original command owner really settled the held write')
  assert.doesNotMatch(h.view(), /Settings · Tools · Web Search \/ Fetch/u,
    'the retired page is gone and can never paint a late verdict')
  // A fresh page is clean: the SAME open workspace mounts it from the still
  // selected Web row and reads the settled Host value, never a replay.
  await key(h, ENTER)
  await settlePainted(h, 'the fresh page after the late settlement', frame =>
    frame.includes('Web Search Provider') && !frame.includes('Loading…'))
  assert.match(h.view(), /Current: DeepSeek Search API/u)
  assert.doesNotMatch(h.view(), /Saving…/u)
})

// ── PR2: the official USER-layer restore through the real page/queue ───────

test('the Search Detail restores the deployment default through ONE official unset and re-evaluates Billing', async t => {
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  assert.match(h.view(), /Current: DeepSeek Search API/u)
  await chooseCandidate(h, 0) // Automatic (the deployment composes no Search provider)
  assert.match(h.view(), /› Automatic/u, 'the Automatic row is a real confirmable entry')
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'restore-search', mark)
  await settlePainted(h, 'the restored Search selection', frame =>
    frame.includes('Saved') && frame.includes('Current: Automatic'))
  assert.deepEqual(h.writes, ['restore-search'], 'exactly ONE official unset, never a provider id write')
  assert.equal(h.store.web.searchProvider, undefined, 'the deployment value applies again')
  assert.equal(h.store.web.providerSelection.search.userSet, false, 'the only Search USER field is gone')
  // The Billing row follows the FRESH effective route: Automatic no longer
  // selects the billed Search API, so it is inert with zero writes.
  await webListTop(h)
  await openWebRow(h, 4)
  assert.match(h.view(), /Current: Not selected/u)
  assert.doesNotMatch(h.view(), /Confirm \[Enter\]/u, 'Billing is not writable for an Automatic route')
  await key(h, ENTER)
  await new Promise(resolve => setTimeout(resolve, 10))
  await h.vt.waitForRender()
  assert.deepEqual(h.writes, ['restore-search'], 'the Billing row never writes after the reset')
})

test('the Fetch Detail restores the deployment HTTP default and the sibling Web fields are untouched', async t => {
  const h = setup({ fetchProvider: 'deepseek-fetch-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 1)
  assert.match(h.view(), /Current: DeepSeek Fetch API/u)
  await chooseCandidate(h, 0) // HTTP — the deployment default row
  assert.match(h.view(), /› HTTP · deployment default/u,
    'the highlight moved to the deployment-default row while the API row keeps [current]')
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'restore-fetch', mark)
  await settlePainted(h, 'the restored Fetch selection', frame =>
    frame.includes('Saved') && frame.includes('Current: HTTP'))
  assert.deepEqual(h.writes, ['restore-fetch'])
  assert.equal(h.store.web.fetchProvider, 'http')
  assert.deepEqual(h.store.web.api, { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
    'the reset never touches the web-deepseek-api section')
  assert.deepEqual(h.store.web.credential, { configured: true, source: 'file' },
    'the reset never touches the credential fact')
  await webListTop(h)
  await openWebRow(h, 5)
  assert.match(h.view(), /Current: Not selected/u, 'HTTP is not the billed Fetch API route')
  // The base HTTP candidate is now the inherited current value: confirming it
  // is a real zero-write Saved, and the Esc ladder leaves the page.
  await webListTop(h)
  await openWebRow(h, 1)
  await chooseCandidate(h, 0)
  const inheritedMark = settledWritesMark(h)
  await key(h, ENTER)
  await settlePainted(h, 'the zero-write deployment verdict', frame => frame.includes('No changes'))
  assert.equal(h.settledWrites().length, inheritedMark, 'the inherited deployment value needs no write')
  await key(h, ESC)
  await key(h, ESC)
  assert.doesNotMatch(h.view(), /Search API Result Count/u, 'the provider reset path returns to the Tools rows')
})

test('the rc.5 sibling residual is reported truthfully: the reset Verifies on the restored effective value', async t => {
  // The real rc.5 Host keeps an explicit USER value equal to the deployment
  // base while the same section carries another override. The page must credit
  // the reset by the FRESH effective value and state the residual, never claim
  // the USER field vanished.
  const h = setup({
    fetchProvider: 'deepseek-fetch-api',
    restoreSelection: providerLayers({ fetchBase: 'http', fetchUser: { id: 'http' } }),
  })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 1)
  await chooseCandidate(h, 0)
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'restore-fetch', mark)
  await settlePainted(h, 'the residual reset verdict', frame =>
    frame.includes('Saved') && frame.includes('Current: HTTP'))
  assert.deepEqual(h.writes, ['restore-fetch'])
  assert.equal(h.store.web.providerSelection.fetch.userSet, true, 'the official Host kept the explicit USER value')
  // The residual is stated in the Detail notes, below the candidate rows.
  let notes = detailPaneText(h.vt)
  for (let step = 0; step < 8 && !notes.includes('USER layer still carries'); step += 1) {
    await key(h, '\x1b[6~')
    notes = detailPaneText(h.vt)
  }
  assert.match(notes, /USER layer still carries this value explicitly/u,
    `the page states the residual instead of claiming a removal:\n${notes}`)
})

test('a stale restore gesture is refused with ZERO writes after another Writer moves the USER layer', async t => {
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 0) // Automatic, observed against the old Search USER pin
  // Another Host writer restores the server-side pin between the page read and
  // the Confirm. The queue head must refuse the stale clear gesture.
  h.store.web.searchProvider = 'deepseek-official'
  h.store.web.providerSelection = providerLayers({ searchUser: { id: 'deepseek-official' }, fetchBase: 'http' })
  h.store.web.authority = { ...h.store.web.authority, webRevision: h.store.web.authority.webRevision + 1 }
  await key(h, ENTER)
  const refused = await settlePainted(h, 'the stale restore refusal', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.match(detailPaneText(h.vt), /the Host Web settings section changed since the page read it/u)
  assert.deepEqual(h.writes, [], 'a stale clear gesture writes NOTHING')
  assert.equal(h.store.web.searchProvider, 'deepseek-official', 'the external value is preserved')
})

test('a restore gesture is refused when the deployment selection changed under it', async t => {
  const h = setup({ searchProvider: 'deepseek-search-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 0) // Automatic under a deployment with no Search provider
  h.store.web.providerSelection = providerLayers({
    searchBase: 'deepseek-official',
    searchUser: { id: 'deepseek-search-api' },
    fetchBase: 'http',
  })
  await key(h, ENTER)
  const refused = await settlePainted(h, 'the deployment-change refusal', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.match(detailPaneText(h.vt), /the Host Web selection changed since the page read it/u)
  assert.deepEqual(h.writes, [], 'a gesture decided against another deployment default writes NOTHING')
  assert.equal(h.store.web.providerSelection.search.baseId, 'deepseek-official')
})

test('a rejected restore is attributed from a fresh read and never claims Saved', async t => {
  const h = setup({ fetchProvider: 'deepseek-fetch-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 1)
  await chooseCandidate(h, 0)
  h.store.failNext = 'SETTINGS_CONFLICT: revision moved'
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'restore-fetch', mark)
  const refused = await settlePainted(h, 'the rejected restore verdict', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.match(refused, /SETTINGS_CONFLICT/u)
  assert.doesNotMatch(refused, /Saved/u)
  assert.deepEqual(h.writes, [], 'the rejected official unset did not land')
  assert.equal(h.store.web.fetchProvider, 'deepseek-fetch-api', 'the Host keeps its value')
})

test('a restore whose read-back is unreadable is Could not confirm save, never Saved', async t => {
  const h = setup({ fetchProvider: 'deepseek-fetch-api' })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 1)
  await chooseCandidate(h, 0)
  const releaseReadback = await dispatchWithHeldUnreadableReadback(h, () => key(h, ENTER))
  t.onTestFinished(releaseReadback)
  releaseReadback()
  const unknown = await settlePainted(h, 'the unreadable restore read-back', frame =>
    frame.includes('Could not confirm save') && !frame.includes('Saving…'))
  assert.match(detailPaneText(h.vt), /the Host readback after the write was unavailable/u)
  assert.doesNotMatch(unknown, /Saved/u)
  assert.deepEqual(h.writes, ['restore-fetch'], 'the official unset really ran')
})

test('a deployment-composed official Search provider is restored through the official reset, then inherited confirms write nothing', async t => {
  const h = setup({
    searchProvider: 'deepseek-search-api',
    selection: providerLayers({
      searchBase: 'deepseek-official',
      searchUser: { id: 'deepseek-search-api' },
      fetchBase: 'http',
    }),
  })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  assert.match(h.view(), /Current: DeepSeek Search API/u)
  assert.match(h.view(), /DeepSeek server-side search · deployment default/u,
    'the deployment-composed candidate is named as the deployment default')
  assert.match(h.view(), /› DeepSeek Search API \[current\]/u,
    'the USER override owns the current chip until it is reset')
  // Select the server-side candidate (the deployment value, not an explicit
  // provider-id write) — the row maps to the official reset.
  await chooseCandidate(h, 0)
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'restore-search', mark)
  await settlePainted(h, 'the deployment-default reset', frame =>
    frame.includes('Saved') && frame.includes('Current: DeepSeek server-side search'))
  assert.deepEqual(h.writes, ['restore-search'], 'the deployment value is restored through unset only')
  assert.equal(h.store.web.providerSelection.search.userSet, false)
  // Confirming the same inherited candidate again performs no write.
  const inheritedMark = settledWritesMark(h)
  await key(h, ENTER)
  await settlePainted(h, 'the inherited confirm verdict', frame => frame.includes('No changes'))
  assert.equal(h.settledWrites().length, inheritedMark, 'an inherited value is never re-pinned by a confirm')
})

test('a custom deployment selection is restorable through its ONE "Use deployment default" entry', async t => {
  const h = setup({
    searchProvider: 'acme-search',
    selection: providerLayers({
      searchBase: 'acme-provider-v2',
      searchUser: { id: 'acme-search' },
      fetchBase: 'http',
    }),
  })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  const detail = h.view()
  assert.match(detail, /Current: acme-search/u)
  assert.match(detail, /› Use deployment default · deployment default: acme-provider-v2/u,
    'the custom deployment value is shown safely next to the reset entry')
  assert.doesNotMatch(detail, /› DeepSeek (server-side search|Search API)/u,
    'no explicit official candidate is offered while the custom route is effective')
  await chooseCandidate(h, 0)
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'restore-search', mark)
  await settlePainted(h, 'the custom deployment restore', frame =>
    frame.includes('Saved') && frame.includes('Current: acme-provider-v2'))
  assert.deepEqual(h.writes, ['restore-search'], 'the custom id is never written as a provider')
  assert.equal(h.store.web.searchProvider, 'acme-provider-v2')
})

test('an inherited custom deployment route offers no reset and no write', async t => {
  const h = setup({
    searchProvider: 'acme-provider-v2',
    selection: providerLayers({ searchBase: 'acme-provider-v2', fetchBase: 'http' }),
  })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  const detail = h.view()
  assert.match(detail, /Current: acme-provider-v2/u)
  assert.match(detail, /CUSTOM route/u)
  assert.doesNotMatch(detail, /› /u, 'an inherited custom route has nothing to reset')
  assert.doesNotMatch(detail, /Confirm \[Enter\]/u)
  await key(h, ENTER)
  await new Promise(resolve => setTimeout(resolve, 10))
  await h.vt.waitForRender()
  assert.deepEqual(h.writes, [], 'an inherited custom route is never silently replaced or reset')
})

test('a USER value equal to the deployment base is still an override: choosing it sends the official reset', async t => {
  // AC03: the effective/base comparison cannot see this override; only the raw
  // USER own-field can. Confirming the deployment candidate must therefore run
  // the official unset (never a zero-write verdict).
  const h = setup({
    searchProvider: 'deepseek-official',
    selection: providerLayers({
      searchBase: 'deepseek-official',
      searchUser: { id: 'deepseek-official' },
      fetchBase: 'http',
    }),
  })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  assert.match(h.view(), /Current: DeepSeek server-side search/u)
  assert.match(h.view(), /DeepSeek server-side search \[current\] · deployment default/u,
    'the base candidate is current on the EFFECTIVE value')
  await chooseCandidate(h, 0)
  const mark = settledWritesMark(h)
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'restore-search', mark)
  await settlePainted(h, 'the same-value override reset', frame =>
    frame.includes('Saved') && frame.includes('Current: DeepSeek server-side search'))
  assert.deepEqual(h.writes, ['restore-search'],
    'a USER own-field equal to the base is not treated as already-inherited')
  assert.equal(h.store.web.providerSelection.search.userSet, false)
})

// ── SUX-06A T3: the mounted app over the REAL RemoteConfigPort/mirror queue ──

/** A minimal real RemoteConfigPort fixture: the production mirror, write queue
 *  and Web adapter over structural generated remotes. It is the same fixture
 *  shape `settings-acp-controls.test.ts` uses for the real queue head; this
 *  file only adds the two Web namespaces and their mutation calls. */
function createRemoteWebPort(): {
  readonly port: RemoteConfigPort
  readonly namespaces: Map<string, { ns: string; value?: unknown; base?: unknown; user?: unknown; revision: number }>
  readonly mutateCalls: Array<{ readonly ns: string; readonly ops: readonly { readonly op: string; readonly path: readonly string[]; readonly value?: unknown }[]; readonly revision: number | undefined; readonly destination: 'A' | 'B' }>
  readonly writeLifetime: RemoteConfigWriteLifetime
  /** Replace the Host identity while keeping the SAME numeric revisions and
   *  (unless requested) the SAME values: the exact wrong-Host negative control. */
  readonly replaceHost: (requested?: 'search' | 'fetch' | 'base') => void
  /** Hold the NEXT official mutate after it entered the mirror queue, so a
   *  queued decision can be replaced before its queue turn. */
  readonly holdNextMutation: () => { readonly entered: Promise<void>; readonly release: () => void }
  /** Run after an accepted mutation applied, before the post-write refresh. */
  readonly setAfterMutation: (hook: (() => void) | undefined) => void
  /** Make the NEXT invoked mutation apply and then report an unknown failure. */
  readonly failAfterApply: (reason: string) => void
  readonly describeCalls: () => number
} {
  let generation: object = { id: 'web-t3-generation-a' }
  let phase: 'A' | 'B' = 'A'
  const namespaces = new Map<string, { ns: string; value?: unknown; base?: unknown; user?: unknown; revision: number }>()
  namespaces.set('pi-tui-preferences', {
    ns: 'pi-tui-preferences',
    value: { ...DEFAULT_DOC },
    base: { ...DEFAULT_DOC },
    user: { ...DEFAULT_DOC },
    revision: 1,
  })
  namespaces.set('web', {
    ns: 'web',
    value: { searchProvider: 'deepseek-official', fetchProvider: 'http' },
    base: { fetchProvider: 'http' },
    user: { searchProvider: 'deepseek-official' },
    revision: 4,
  })
  namespaces.set('web-deepseek-api', {
    ns: 'web-deepseek-api',
    value: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
    revision: 8,
  })
  const mutateCalls: Array<{ readonly ns: string; readonly ops: readonly { readonly op: string; readonly path: readonly string[]; readonly value?: unknown }[]; readonly revision: number | undefined; readonly destination: 'A' | 'B' }> = []
  let hold: { readonly entered: () => void; readonly released: Promise<void> } | undefined
  let describeCalls = 0
  let afterMutation: (() => void) | undefined
  let afterApplyFailure: string | undefined
  const remote = {
    settings: {
      describe: async () => {
        describeCalls += 1
        return {
          ok: true as const,
          value: {
            writable: true,
            hasDocument: true,
            namespaces: [...namespaces.values()].map(entry => structuredClone(entry)),
          },
        }
      },
      update: async () => ({ ok: true as const, value: {} }),
      replace: async () => ({ ok: true as const, value: {} }),
      mutate: async (
        ns: string,
        ops: readonly { readonly op: string; readonly path: readonly string[]; readonly value?: unknown }[],
        revision: number | undefined,
      ) => {
        const entry = namespaces.get(ns)
        if (entry === undefined) return { ok: false as const, error: { code: 'settings/absent', message: 'no section' } }
        if (revision !== undefined && revision !== entry.revision) {
          return { ok: false as const, error: { code: 'settings/conflict', message: `revision ${revision} != ${entry.revision}` } }
        }
        const destination = phase
        if (hold !== undefined) {
          const current = hold
          hold = undefined
          current.entered()
          await current.released
        }
        mutateCalls.push({ ns, ops: structuredClone(ops), revision, destination })
        const value = { ...(entry.value as Record<string, unknown>) }
        const user = { ...(entry.user as Record<string, unknown> | undefined) }
        const base = (entry.base ?? {}) as Record<string, unknown>
        for (const op of ops) {
          const key = op.path[0]!
          if (op.op === 'set') {
            value[key] = op.value
            user[key] = op.value
          } else if (base[key] !== undefined) {
            value[key] = base[key]
            user[key] = base[key]
          } else {
            delete value[key]
            delete user[key]
          }
        }
        entry.value = value
        entry.user = user
        entry.revision += 1
        afterMutation?.()
        if (afterApplyFailure !== undefined) {
          const reason = afterApplyFailure
          afterApplyFailure = undefined
          return { ok: false as const, error: { code: 'settings/rejected', message: reason } }
        }
        return { ok: true as const, value: {} }
      },
    },
    credentials: { describe: async () => ({ ok: true as const, value: { configured: true, source: 'file' } }) },
    llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
    permissionPresets: { catalog: async () => ({ ok: true as const, value: { options: [], defaultPreset: undefined } }) },
    agentPresets: { list: async () => ({ ok: true as const, value: { presets: [] } }) },
    $on: () => () => {},
  }
  const writeLifetime = new RemoteConfigWriteLifetime()
  const port = new RemoteConfigPort({
    remote,
    connection: { generation: { getSnapshot: () => generation, subscribe: () => () => {} } },
  } as never, { writeLifetime })
  const replaceHost = (requested?: 'search' | 'fetch' | 'base'): void => {
    generation = { id: 'web-t3-generation-b' }
    phase = 'B'
    // A and B are INDEPENDENT stores: every namespace is cloned before B's
    // requested value is applied, so a held predecessor still mutates A only.
    for (const [ns, entry] of [...namespaces]) namespaces.set(ns, structuredClone(entry))
    const web = namespaces.get('web')!
    const value = { ...(web.value as Record<string, unknown>) }
    const user = { ...(web.user as Record<string, unknown>) }
    if (requested === 'search') {
      value.searchProvider = 'deepseek-search-api'
      user.searchProvider = 'deepseek-search-api'
    } else if (requested === 'fetch') {
      value.fetchProvider = 'deepseek-fetch-api'
      user.fetchProvider = 'deepseek-fetch-api'
    } else if (requested === 'base') {
      value.searchProvider = 'deepseek-official'
      user.searchProvider = 'deepseek-official'
      value.fetchProvider = 'http'
      user.fetchProvider = 'http'
    }
    namespaces.set('web', { ...web, value, user })
  }
  const holdNextMutation = (): { readonly entered: Promise<void>; readonly release: () => void } => {
    let signalEntered: () => void = () => {}
    let signalRelease: () => void = () => {}
    const entered = new Promise<void>(resolve => { signalEntered = resolve })
    const released = new Promise<void>(resolve => { signalRelease = resolve })
    hold = { entered: signalEntered, released }
    return { entered, release: () => signalRelease() }
  }
  return {
    port,
    namespaces,
    mutateCalls,
    writeLifetime,
    replaceHost,
    holdNextMutation,
    setAfterMutation: hook => { afterMutation = hook },
    failAfterApply: reason => { afterApplyFailure = reason },
    describeCalls: () => describeCalls,
  }
}

test('a mounted Web page binds the REAL RemoteConfigPort capture to the target namespace revision', async t => {
  const remote = createRemoteWebPort()
  await remote.port.describe()
  const h = setup({ remoteConfig: remote.port })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2) // DeepSeek Search API
  // An external writer moves the SAME `web` namespace (a sibling field) after
  // the page painted its decision.
  const web = remote.namespaces.get('web')!
  web.value = { ...(web.value as Record<string, unknown>), fetchProvider: 'deepseek-fetch-api' }
  web.user = { ...(web.user as Record<string, unknown>), fetchProvider: 'deepseek-fetch-api' }
  web.revision += 1
  const callsBefore = remote.mutateCalls.length
  await key(h, ENTER)
  const refused = await settlePainted(h, 'the stale provider decision', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.equal(remote.mutateCalls.length, callsBefore, 'the stale capture dispatches ZERO target mutations')
  assert.equal((remote.namespaces.get('web')!.value as Record<string, unknown>).searchProvider, 'deepseek-official')
  assert.match(detailPaneText(h.vt), /the Host Web settings section changed since the page read it/u)

  // A fresh explicit gesture reads the NEW authority and writes exactly once.
  await key(h, 'r')
  await settlePainted(h, 'the fresh Remote read', frame => frame.includes('Current: DeepSeek server-side search'))
  await chooseCandidate(h, 2)
  await key(h, ENTER)
  await settlePainted(h, 'the fresh Remote write', frame =>
    frame.includes('Saved') && frame.includes('Current: DeepSeek Search API'))
  const writes = remote.mutateCalls.filter(call => call.ns === 'web')
  assert.equal(writes.length, 1, 'exactly ONE real web mutation, by the fresh gesture')
  assert.equal(writes[0]?.revision, 5, 'the fresh gesture dispatched at the NEW revision')
  assert.deepEqual(writes[0]?.ops, [{ op: 'set', path: ['searchProvider'], value: 'deepseek-search-api' }])
})

test('a replaced Remote Host with the SAME revisions never receives the stale decision', async t => {
  const remote = createRemoteWebPort()
  await remote.port.describe()
  const h = setup({ remoteConfig: remote.port })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  // Hold the mirror write queue with an unrelated predecessor on the SAME queue.
  const held = remote.holdNextMutation()
  const predecessor = remote.port.web.setSearchApiCount(20, (await remote.port.web.read())!)
  await held.entered
  // The page's provider decision is admitted to the ACTUAL mirror queue behind
  // the held predecessor (the write lifetime registers synchronously at the
  // queue admission; the predecessor is the other pending write).
  await key(h, ENTER)
  for (let attempt = 0; attempt < 200 && remote.writeLifetime.pendingCount() < 2; attempt += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(remote.writeLifetime.pendingCount(), 2,
    'the target write reached the actual mirror queue before the replacement')
  // Replace the Host with B: SAME numeric revisions and values.
  remote.replaceHost()
  held.release()
  await predecessor
  const refused = await settlePainted(h, 'the replaced-Host refusal', frame =>
    frame.includes('Could not save') && !frame.includes('Saving…'))
  assert.equal(remote.mutateCalls.filter(call => call.ns === 'web').length, 0,
    'the stale A decision never reaches B, even at the same numeric revision/value')
  assert.equal(remote.mutateCalls.at(-1)?.destination, 'A',
    'the held predecessor mutated A only, never the independent B store')
  assert.equal((remote.namespaces.get('web')!.value as Record<string, unknown>).searchProvider, 'deepseek-official')
  assert.match(refused, /the Host authority changed/u)

  // A fresh B gesture writes exactly once at B's revision.
  await key(h, 'r')
  await settlePainted(h, 'the fresh B read', frame => frame.includes('Current: DeepSeek server-side search'))
  await chooseCandidate(h, 2)
  await key(h, ENTER)
  await settlePainted(h, 'the fresh B write', frame =>
    frame.includes('Saved') && frame.includes('Current: DeepSeek Search API'))
  const webWrites = remote.mutateCalls.filter(call => call.ns === 'web')
  assert.equal(webWrites.length, 1, 'exactly ONE real web mutation, by the fresh B gesture')
  assert.equal(webWrites[0]?.revision, 4, 'the fresh B gesture dispatched at B\'s own revision')
  assert.equal(webWrites[0]?.destination, 'B', 'the fresh gesture is the first write against B')
})

test('an accepted Remote write whose post-receipt Host was replaced is unverified, not Saved', async t => {
  const remote = createRemoteWebPort()
  await remote.port.describe()
  const h = setup({ remoteConfig: remote.port })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  // The accepted A mutate is followed by a Host replacement whose B already
  // holds the requested value: the value must not be attributed to A.
  remote.setAfterMutation(() => { remote.replaceHost('search') })
  await key(h, ENTER)
  const frame = await settlePainted(h, 'the post-receipt replacement verdict', f =>
    f.includes('Could not confirm save') && !f.includes('Saving…'))
  assert.match(frame, /The change may have been saved\. Refresh and check\./u)
  assert.doesNotMatch(frame, /Saved/u, 'B\'s coincidental value is never attributed to A')
  const webWrites = remote.mutateCalls.filter(call => call.ns === 'web')
  assert.equal(webWrites.length, 1, 'A dispatched exactly once; the unknown receipt is never replayed')
  assert.equal(webWrites[0]?.destination, 'A', 'the accepted invocation belongs to A, not the replacement B')
  assert.equal((remote.namespaces.get('web')!.value as Record<string, unknown>).searchProvider, 'deepseek-search-api',
    'B really holds the requested value; the UI simply does not attribute it')
  assert.ok(h.diagnostics.some(entry => entry.level === 'warn'
    && (entry.detail as { outcome?: string }).outcome === 'unverified'),
  'the command owner diagnosed the accepted-but-replaced receipt as unverified')
})

test('the delegated Confirm re-proves the live authority generation, not only the painted revision', async () => {
  let facts: WebSettingsFacts = {
    kind: 'ready',
    settings: {
      searchProvider: 'deepseek-official',
      fetchProvider: 'http',
      providerSelection: providerLayers({ searchUser: { id: 'deepseek-official' }, fetchBase: 'http' }),
      api: { searchBilling: 'auto', fetchBilling: 'auto', count: 10, sendOriginalQuestion: true },
      advanced: {},
      credential: { configured: true, source: 'file' },
      authority: { generation: {}, webRevision: 4, apiRevision: 8 },
    },
  }
  const commits: string[] = []
  const page = new WebSettingsPage({
    readFacts: () => facts,
    writableRefusal: () => undefined,
    credentialAvailable: () => true,
    commit: async request => {
      commits.push(`${request.rowId}:${request.kind}`)
      return { kind: 'verified', actual: '10' }
    },
    refresh: () => {},
    navigateToModels: () => {},
    requestRender: () => {},
    run: (_label, task) => { void task() },
    done: () => {},
  })
  const drain = async (): Promise<void> => {
    for (let index = 0; index < 40; index += 1) await Promise.resolve()
  }
  try {
    page.focused = true
    page.setMaxRows(20)
    page.render(140)
    page.handleInput('\r') // provider Detail
    page.render(140)
    page.handleInput('\x1b[B') // current server-side -> DeepSeek Search API
    page.render(140)
    // Positive control: the same frame's delegated span dispatches.
    page.activateBarSpan('web:confirm')
    await drain()
    assert.equal(commits.length, 1)
    // A generation-only replacement (SAME revisions/values) without repainting:
    // the painted decision's capture no longer belongs to the live authority.
    facts = {
      kind: 'ready',
      settings: {
        ...facts.settings,
        authority: { ...facts.settings.authority, generation: {} },
      },
    }
    page.activateBarSpan('web:confirm')
    await drain()
    assert.equal(commits.length, 1, 'the generation-only replacement refuses the delegated dispatch')
  } finally {
    page.dispose()
  }
})

test('an invoked unknown receipt stays outcome-unconfirmed even when the write applied', async t => {
  const remote = createRemoteWebPort()
  await remote.port.describe()
  const h = setup({ remoteConfig: remote.port })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0) // provider
  await chooseCandidate(h, 2)
  // A applied the write; the Host then reports an unknown post-persist failure
  // and B is at its BASE value. The requested value is not B's, so a
  // value-based guess can never turn this into verified.
  remote.setAfterMutation(() => { remote.replaceHost('base') })
  remote.failAfterApply('settings/rejected: post-persist Loader failure')
  await key(h, ENTER)
  const frame = await settlePainted(h, 'the invoked unknown receipt', f =>
    f.includes('Could not confirm save') && !f.includes('Saving…'))
  assert.doesNotMatch(frame, /Saved/u)
  assert.ok(h.diagnostics.some(entry => entry.level === 'warn'
    && (entry.detail as { outcome?: string }).outcome === 'outcome-unconfirmed'),
  'the command owner keeps the invoked unknown receipt distinct from a proven refusal')
  const webWrites = remote.mutateCalls.filter(call => call.ns === 'web')
  assert.equal(webWrites.length, 1, 'the invocation happened exactly once and was never replayed')
  assert.equal(webWrites[0]?.destination, 'A', 'the one invocation belongs to A')
  assert.equal((remote.namespaces.get('web')!.value as Record<string, unknown>).searchProvider,
    'deepseek-official', 'B is at its base value, not the requested value')
})

test('a real Remote unknown receipt held across page disposal is diagnosed once and never replayed', async t => {
  const remote = createRemoteWebPort()
  await remote.port.describe()
  const h = setup({ remoteConfig: remote.port })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2)
  const held = remote.holdNextMutation()
  await key(h, ENTER)
  await held.entered
  // The page is disposed while the actual invocation is still held. The write
  // must settle once in its original owner, replace B at base and stay unknown.
  remote.setAfterMutation(() => { remote.replaceHost('base') })
  remote.failAfterApply('settings/rejected: post-persist Loader failure')
  h.dispose()
  held.release()
  for (let attempt = 0; attempt < 300 && h.diagnostics.length === 0; attempt += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(h.diagnostics.length, 1, 'the original owner diagnosed the late unknown receipt once')
  assert.equal((h.diagnostics[0]!.detail as { outcome?: string }).outcome, 'outcome-unconfirmed')
  const webWrites = remote.mutateCalls.filter(call => call.ns === 'web')
  assert.equal(webWrites.length, 1, 'the held invocation ran exactly once')
  assert.equal(webWrites[0]?.destination, 'A')
  assert.equal((remote.namespaces.get('web')!.value as Record<string, unknown>).searchProvider,
    'deepseek-official', 'B is at base and the late result never claims a save')
  assert.equal(remote.writeLifetime.pendingCount(), 0, 'the late write reached terminal idle')
})

test('an accepted write whose postterminal observation was revoked is unverified', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 2) // count
  await chooseCandidate(h, 2) // 20
  h.store.revokeAfterNextWrite = true
  await key(h, ENTER)
  const frame = await settlePainted(h, 'the revoked postterminal observation', f =>
    f.includes('Could not confirm save') && !f.includes('Saving…'))
  assert.doesNotMatch(frame, /Saved/u)
  assert.ok(h.diagnostics.some(entry => entry.level === 'warn'
    && (entry.detail as { outcome?: string }).outcome === 'unverified'))
  assert.equal(h.store.web.api.count, 20, 'the accepted write applied once')
  assert.deepEqual(h.writes.filter(label => label.startsWith('count:')), ['count:20'])
})

test('a real Remote A→B replacement refuses an old pointer with no page read, then a fresh pointer confirms B', async t => {
  const remote = createRemoteWebPort()
  await remote.port.describe()
  const h = setup({ remoteConfig: remote.port })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 2) // count
  await chooseCandidate(h, 2) // 20
  const oldPoint = paintedPoint(h, 'Confirm [Enter]')
  pressPoint(h, oldPoint.row, oldPoint.column + 1)
  // B is ready in the ACTUAL mirror with the SAME numeric revisions; the page
  // still holds A. No r/key/resize occurs between press and release.
  remote.replaceHost()
  await remote.port.describe()
  releasePoint(h, oldPoint.row, oldPoint.column + 1)
  await h.vt.waitForRender()
  assert.equal(remote.mutateCalls.filter(call => call.ns === 'web-deepseek-api').length, 0,
    'the old A pointer never reaches the real B mirror')
  assert.doesNotMatch(h.view(), /Saved/u, 'A was never painted as B current Saved')
  // Explicit r publishes B; the fresh pointer Confirm writes exactly once.
  await key(h, 'r')
  await settlePainted(h, 'the fresh B count Detail', f => f.includes('Current: 10') && f.includes('Confirm [Enter]'))
  await settlePointerClick(h)
  const newPoint = paintedPoint(h, 'Confirm [Enter]')
  pressPoint(h, newPoint.row, newPoint.column + 1)
  releasePoint(h, newPoint.row, newPoint.column + 1)
  await settlePainted(h, 'the fresh B count Saved', f => f.includes('Current: 20') && f.includes('Saved'))
  const countWrites = remote.mutateCalls.filter(call => call.ns === 'web-deepseek-api')
  assert.equal(countWrites.length, 1, 'exactly one B count write')
  assert.equal(countWrites[0]?.destination, 'B')
  await key(h, '\x1b')
  assert.equal((remote.namespaces.get('web-deepseek-api')!.value as Record<string, unknown>).count, 20)
})

test('the unpainted rail/child handoff admits only the real Esc and never a second seat transfer', async t => {
  const h = setup({ columns: 80, rows: 24 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  const readsBefore = h.readCount()
  // From the painted child list, yield to the rail and send a second Tab BEFORE
  // any destination frame paints. The awaiting-paint admission must drop it.
  h.vt.sendInput('\x1b[Z')
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  assert.match(h.view(), /\[Categories \(10\)\]/u,
    `the rail seat is the one that paints after the unpainted handoff:\n${h.view()}`)
  assert.match(h.view(), /Up\/Down select/u, 'the rail bar owns the physical last row')
  assert.equal(h.readCount(), readsBefore, 'neither seat transfer starts a Host read')
  // Reverse: from the painted rail, hand the seat to the child and press the
  // REAL Esc before its frame paints. The logical child seat's Back ladder must
  // still run (list root -> the real Rows origin).
  h.vt.sendInput('\r')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.match(h.view(), /Settings · Tools · Rows/u,
    `the immediate real Esc ran the child Back ladder:\n${h.view()}`)
  assert.equal(h.readCount(), readsBefore, 'the Back ladder never re-reads the Host')
})

test('a rejected child click never steals the rail seat; a real row click does', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await key(h, '\x1b[Z') // painted rail, the child list is the passive preview
  assert.match(h.view(), /\[Categories \(10\)\]/u)
  const readsBefore = h.readCount()
  const rows = h.view().split('\n')
  const headerRow = rows.findIndex(line => line.includes('Current / Detail'))
  assert.ok(headerRow >= 0, `the pane header is painted:\n${h.view()}`)
  const label = rows[headerRow]!.indexOf('Web Search / Fetch')
  const listStart = rows[headerRow]![label - 1] === '[' ? label - 1 : label
  const contentRow = headerRow + 1
  // The 2-cell child gutter and the passive Detail carry no target. Neither a
  // completed click there nor a row-to-row mismatch may steal the rail seat.
  // At 120 columns the child bodyWidth is 96, so the elastic List is 39 cells.
  pointerClick(h, contentRow, listStart + 39)
  await h.vt.waitForRender()
  assert.match(h.view(), /\[Categories \(10\)\]/u, 'the gutter never steals the rail seat')
  pointerClick(h, contentRow, listStart + 39 + 2 + 10)
  await h.vt.waitForRender()
  assert.match(h.view(), /\[Categories \(10\)\]/u, 'the passive Detail has no action target')
  h.vt.sendInput(`\x1b[<0;${listStart + 2 + 1};${contentRow + 1}M`)
  h.vt.sendInput(`\x1b[<0;${listStart + 2 + 1};${contentRow + 2}m`)
  await h.vt.waitForRender()
  assert.match(h.view(), /\[Categories \(10\)\]/u, 'a row-to-row mismatch never transfers the seat')
  // A REAL painted list-row click is the only seat transfer. The mismatch
  // press above used the same cells, so pace past the alt-screen's double-click
  // word-selection window first.
  await settlePointerClick(h)
  pointerClick(h, contentRow, listStart + 2)
  await h.vt.waitForRender()
  assert.match(h.view(), /\[Web Search \/ Fetch\]/u, 'the real row click takes the child list seat')
  assert.match(h.view(), /Open \[Enter\]/u)
  assert.equal(h.readCount(), readsBefore, 'pointer seat transitions start no Host read')
})

test('the 200-column Web workbench aligns its widened List, gutter and Detail targets', async t => {
  const h = setup({ columns: 200, rows: 20 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  const lines = (): string[] => h.view().split('\n')
  const headerRow = lines().findIndex(line => line.includes('Current / Detail'))
  assert.ok(headerRow >= 0, `the dual pane header must be painted:\n${h.view()}`)
  const header = lines()[headerRow]!
  const label = header.indexOf('Web Search / Fetch')
  const listStart = header[label - 1] === '[' ? label - 1 : label
  const detailStart = header.indexOf('Current / Detail')
  assert.equal(detailStart - listStart, 68 + 2, 'the elastic 68-cell List is followed by the 2-cell gutter')
  const contentRow = headerRow + 1
  assert.equal(lines()[contentRow]!.indexOf('Current: DeepSeek server-side search'), detailStart,
    'the body Detail text starts at the widened pane boundary')

  const before = h.view()
  for (const x of [detailStart - 2, detailStart - 1] as const) {
    h.vt.sendInput(`\x1b[<65;${x + 1};${contentRow + 1}M`)
    await h.vt.waitForRender()
    assert.equal(h.view(), before, `the gutter wheel at x=${String(x)} is inert`)
  }

  await key(h, '\t') // hand the Detail the active device
  const optionRow = lines().findIndex(line => line.slice(detailStart).includes('DeepSeek Search API · explicit'))
  assert.ok(optionRow >= 0, `the Search API option must be painted:\n${h.view()}`)
  const optionBefore = h.view()
  pointerClick(h, optionRow, detailStart - 1)
  await h.vt.waitForRender()
  assert.equal(h.view(), optionBefore, 'a gutter click never reaches the Detail option')
  await settlePointerClick(h)
  pointerClick(h, optionRow, detailStart + 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /› DeepSeek Search API/u, 'the painted Detail option starts at the new boundary')
  assert.deepEqual(h.writes, [], 'selecting a Detail option is a local draft only')

  const detailWidth = 200 - detailStart
  const serverSideRow = lines().findIndex(line => line.slice(detailStart).includes('DeepSeek server-side search [current]'))
  assert.ok(serverSideRow >= 0, `the server-side option must be painted:\n${h.view()}`)
  pointerClick(h, serverSideRow, detailStart + detailWidth - 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /› DeepSeek server-side search/u,
    'the right half of the widened Detail target is clickable')
  assert.deepEqual(h.writes, [], 'the right-edge click is also a local draft only')

  await key(h, '\t') // return the keyboard to the List
  const listBefore = h.view()
  h.vt.sendInput(`\x1b[<65;${listStart + 5 + 1};${contentRow + 1}M`)
  await h.vt.waitForRender()
  assert.notEqual(h.view(), listBefore, 'the wheel over the widened List changes its selection')
})

test('a passive single-region wheel moves the visible list, never the hidden Detail', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await pageListSelect(h, 6) // the read-only Search API Override Detail
  await key(h, ENTER)
  assert.match(h.view(), /Current: Host YAML: not set/u)
  // The Tools category re-click is the legal clean-read-only Detail yield: it
  // keeps the mounted page and the retained Detail region while the rail owns
  // the keyboard.
  const tools = paintedWordCell(h, 'Tools')
  pointerClick(h, tools.row, tools.column + 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /\[Categories \(10\)\]/u, 'the clean read-only Detail yielded to the rail')
  // At 80 columns the passive projection paints the LIST only.
  h.vt.resize(80, 24)
  await h.vt.waitForRender()
  const passive = h.view()
  assert.match(passive, /Web Search Provider/u, 'the passive pair paints the visible list')
  assert.doesNotMatch(passive, /Current: Host YAML: not set/u, 'the hidden Detail is not painted')
  const rows = h.view().split('\n')
  const headerRow = rows.findIndex(line => line.includes('Current / Detail') || line.includes('Categories (10)'))
  assert.ok(headerRow >= 0)
  const label = headerRow >= 0 ? rows[headerRow]!.indexOf('Web Search / Fetch') : -1
  const listStart = label >= 0 && rows[headerRow]![label - 1] === '[' ? label - 1 : Math.max(0, label)
  const contentRow = headerRow + 1
  h.vt.sendInput(`\x1b[<65;${listStart + 2 + 1};${contentRow + 1}M`)
  await h.vt.waitForRender()
  assert.match(h.view(), /> Fetch API Override/u,
    `the wheel moved the visible list cursor:\n${h.view()}`)
})

test('an admitted pointer handoff keeps the real Esc valid before the child frame paints', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await key(h, '\x1b[Z') // the painted rail owns the keyboard
  assert.match(h.view(), /\[Categories \(10\)\]/u)
  const readsBefore = h.readCount()
  const rows = h.view().split('\n')
  const headerRow = rows.findIndex(line => line.includes('Current / Detail'))
  assert.ok(headerRow >= 0, `the pane header is painted:\n${h.view()}`)
  const label = rows[headerRow]!.indexOf('Web Search / Fetch')
  const listStart = rows[headerRow]![label - 1] === '[' ? label - 1 : label
  const contentRow = headerRow + 1
  // The real row click is admitted by the child; the Root commits the child
  // seat. The REAL Esc arrives before the destination frame paints.
  pointerClick(h, contentRow, listStart + 2)
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.match(h.view(), /Settings · Tools · Rows/u,
    `the admitted pointer handoff must return to the real origin:\n${h.view()}`)
  assert.equal(h.readCount(), readsBefore, 'the pointer handoff and Back start no Host read')
  assert.equal(h.writes.length, 0)
})

test('a buffered region round-trip cannot replay a stale Confirm', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2) // the visible, genuinely changed candidate
  assert.equal(h.writes.length, 0)
  // Two Tabs retire and re-enter the active Detail with NO intervening paint:
  // the earlier frame's typed decision must not be consumed by the buffered
  // Enter.
  h.vt.sendInput('\t')
  h.vt.sendInput('\t')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.equal(h.writes.length, 0, 'the stale decision writes nothing')
  // The fresh frame republishes the decision; the next Enter confirms once.
  await key(h, ENTER)
  await awaitWriteSettlement(h, 'search:deepseek-search-api', 0)
  assert.deepEqual(h.writes, ['search:deepseek-search-api'])
  await settlePainted(h, 'the verified provider Detail', frame =>
    frame.includes('Current: DeepSeek Search API') && frame.includes('Saved'))
})

test('an explicit Detail Back abandons the unsubmitted candidate', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 0)
  await chooseCandidate(h, 2) // DeepSeek Search API draft
  assert.match(h.view(), /› DeepSeek Search API/u)
  await key(h, ESC) // explicit Detail Back ends the unsubmitted choice
  assert.match(h.view(), /Open \[Enter\]/u)
  await key(h, '\t') // list -> Detail again
  assert.match(h.view(), /Settings · Tools · Web Search \/ Fetch/u)
  assert.match(h.view(), /› DeepSeek server-side search/u,
    'the authoritative current candidate owns the cursor')
  assert.doesNotMatch(h.view(), /› DeepSeek Search API/u, 'the abandoned draft is not revived')
  assert.equal(h.writes.length, 0)
})

test('a buffered region round-trip cannot replay a stale credential Enter', async t => {
  const h = setup()
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 8) // the credential Detail with a visible Configure action
  assert.match(h.view(), /› Configure in Models…/u)
  h.vt.sendInput('\t')
  h.vt.sendInput('\t')
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.doesNotMatch(h.view(), /Settings · Models/u, 'the stale credential action does not navigate')
  assert.match(h.view(), /Settings · Tools · Web Search \/ Fetch/u)
  // The fresh frame's Enter still runs the painted action exactly once.
  await key(h, ENTER)
  await settlePainted(h, 'the fresh credential deeplink', frame =>
    frame.includes('Settings · Models') && frame.includes('DEEPSEEK_API_KEY'))
})

test('a new press on a retired credential body is refused', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 8) // active credential Detail with a visible Configure target
  assert.match(h.view(), /› Configure in Models…/u)
  const configure = paintedWordCell(h, '› Configure in Models…')
  // The legitimate Detail Back retires the frame; NO destination frame paints.
  h.vt.sendInput('\x1b')
  pointerClick(h, configure.row, configure.column + 1)
  await h.vt.waitForRender()
  assert.doesNotMatch(h.view(), /Settings · Models/u, 'a press on the retired credential body never navigates')
  assert.match(h.view(), /Settings · Tools · Web Search \/ Fetch/u)
  assert.match(h.view(), /Open \[Enter\]/u, 'the legitimate List return stays')
})

test('a new press on the retired physical Back does not close the workbench', async t => {
  const h = setup({ columns: 120, rows: 40 })
  t.onTestFinished(h.dispose)
  await openWebPage(h)
  await openWebRow(h, 8) // active credential Detail; its bar paints Back
  assert.match(h.view(), /Back \[Esc\]/u)
  const back = paintedWordCell(h, 'Back [Esc]')
  // The legitimate Detail Back retires the frame; NO destination frame paints.
  h.vt.sendInput('\x1b')
  pointerClick(h, back.row, back.column + 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /Settings · Tools · Web Search \/ Fetch/u,
    'a click on the retired Back does not close the workbench')
  assert.match(h.view(), /Open \[Enter\]/u, 'the List is the legitimate seat, not the close')
  // A FRESH painted Back still closes to the real origin.
  await settlePointerClick(h)
  const freshBack = paintedWordCell(h, 'Back [Esc]')
  pointerClick(h, freshBack.row, freshBack.column + 1)
  await h.vt.waitForRender()
  assert.match(h.view(), /Settings · Tools · Rows/u, 'a current-frame Back still works')
})
