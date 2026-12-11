/**
 * Headless tests for the busy-Enter preference surface (web busyEnter parity):
 * the pure dispatch boundary (resolveSubmitDelivery) applies the web
 * ComposerSubmissionPolicy to agent-facing input while LOCAL commands always
 * execute. The `/settings → Conversation → Submit while busy` UI, its
 * persisted/default/invalid facts and its explicit Confirm are covered by the
 * real Settings workspace suite (`settings-workspace-visual.vitest.ts`); the
 * retired `Extensions → Configure extension settings…` copies were removed in
 * C2-R6. The steer-side semantics (steerAll onlyDraft) live in steer.test.ts;
 * the accelerated chord lives in input-experience.vitest.ts.
 * @module @xmoon76/dsh-pi-tui/busy-enter.vitest
 */

import assert from 'node:assert/strict'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { registerTuiCommands, type TuiCommandRunner, type TuiSettingsLike } from '../../src/commands.ts'
import { LOCAL_COMMANDS, resolveSubmitDelivery } from '../../src/index.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import { DirectCatalogPort } from '../../src/runtime/direct/catalog-direct.ts'
import { DirectConfigPort } from '../../src/runtime/direct/config-direct.ts'
import { DirectHostFilePort } from '../../src/runtime/direct/host-file-direct.ts'
import { registerTuiCommandsWithDirectSeams } from '../support/register-tui-commands.ts'
import { SettingsRegistry } from '../../src/extension/internal/settings-registry.ts'
import { ThemeRegistry } from '../../src/extension/internal/theme-registry.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

test('delivery uses the live line owner before the public fallback', () => {
  const status = { name: 'status' }
  const skill = { name: 'grilling' }
  assert.equal(resolveSubmitDelivery(status, true, 'enter', 'steer'), 'queue')
  assert.equal(resolveSubmitDelivery(status, true, 'enter', 'steer', false), 'steer',
    'a genuine Host line overrides the legacy local name')
  assert.equal(resolveSubmitDelivery(skill, true, 'accelerated', 'queue', true), 'queue',
    'a live local owner overrides the legacy non-local name')
  assert.equal(resolveSubmitDelivery(undefined, true, 'enter', undefined), 'queue')
  assert.equal(resolveSubmitDelivery(undefined, true, 'accelerated', undefined), 'steer')
  assert.equal(resolveSubmitDelivery(undefined, false, 'accelerated', 'steer'), 'queue')
})

// themeOptOut() skips terminal queries under NO_COLOR / FORCE_COLOR=0 /
// CI=true — clear all three so the render paths under test stay live.
process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''
process.env.CI = ''

/** A fake tuiSettings document recording every replace write. */
function fakeTuiSettings(busyEnter: string, localShellSandbox = 'bypass'): { value: TuiSettingsLike; writes: Array<Record<string, unknown>> } {
  const doc: Record<string, unknown> = {
    theme: 'auto', footer: 'full', fullscreen: 'on', busyEnter, localShellSandbox, history: {},
  }
  const writes: Array<Record<string, unknown>> = []
  return {
    writes,
    value: {
      get: () => ({ ...doc }) as unknown as TuiSettingsLike['get'] extends () => infer R ? R : never,
      replace: (next) => {
        writes.push({ ...next })
        Object.assign(doc, next)
        return undefined as unknown
      },
    },
  }
}

/** A fake commands service recording the registered definitions. */
function fakeCommands() {
  const defs: { name: string; handler?: unknown; definitionId?: string; input?: { hint: string; attachments?: boolean } }[] = []
  return {
    defs,
    service: {
      register: (def: { name: string; handler?: unknown; definitionId?: string; input?: { hint: string; attachments?: boolean } }): (() => void) => {
        defs.push(def)
        return () => {}
      },
      // The completion list mirrors the registry (like the real service's
      // effective view), so the advertised-claim surface sees registrations —
      // INCLUDING the descriptor's input kind: fabricating an `input` for an
      // execute-kind command would erase the DSH distinction between a
      // `leadingInput` command (`/goal <objective>`) and a bare one
      // (`/compact`) and make the claim tests pass for the wrong reason.
      list: () => defs.map(def => ({
        name: def.name,
        description: 'a command',
        // The official descriptor carries the registration's own
        // `definitionId` through (PR5 v2 §1C: the origin derivation compares
        // the effective winner's id against this surface's stamped mirrors).
        ...(def.definitionId === undefined ? {} : { definitionId: def.definitionId }),
        ...(def.input === undefined ? {} : { input: def.input }),
      })),
      find: () => undefined,
      execute: async () => undefined,
    },
  }
}

/** Register the TUI commands with a stubbed runner and return /settings. */
function setup(options: { busyEnter?: string; localShellSandbox?: string; extensions?: unknown } = {}) {
  const ctx = new Context()
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const commands = fakeCommands()
  ctx.provide('commands', commands.service as never)
  ctx.provide('settings', { describe: () => [{ ns: 'pi-tui-preferences', user: {} }] } as never)
  const settings = fakeTuiSettings(options.busyEnter ?? 'queue', options.localShellSandbox ?? 'bypass')
  const runner: TuiCommandRunner = {
    webAccess: unavailableWebAccess(),
    acpAccess: unavailableAcpAccess(),
    mcpServers: unavailableMcpServers(),
    beginClientWrite: () => () => {},
    deliveredFilesSnapshot: () => undefined,
    ctx,
    app,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
        ...sessionScopeFacts(() => undefined, () => 0),
        sessionPolicy: unconfiguredSessionPolicyPort(),
        sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
        policy: unconfiguredPolicyObservation(),
        currentSessionId: undefined,
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    defaultSelection: () => undefined,
    defaultIntent: undefined,
    setDefaultIntent: () => {},
    defaultIntentRecord: undefined,
    settleIntent: () => {},
    tuiSettings: settings.value,
    applyFooterSettings: () => {},
    agents: {} as never,
    sessionReader: {
      list: async () => [],
      search: async () => ({ items: [], hasMore: false }),
      projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    catalog: new DirectCatalogPort(ctx as never, () => undefined),
    config: new DirectConfigPort(ctx as never, undefined, () => undefined),
    commandRegistry: ctx.get('commands') as import('../../src/commands.ts').CommandRegistryLike | undefined,
    clientCommands: createClientCommandRegistry(parseCommand),
    hostFile: new DirectHostFilePort(() => undefined),
    hostShellCompletion: { pathAuthority: 'client', pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    interaction: {
      questions: {
        onRequest: () => true,
        subscribe: () => undefined,
        snapshot: () => undefined,
        claimTimedWait: async () => undefined,
        answerContinued: async () => 'not-continued' as const,
      },
      onApprovalRequest: () => {},
      },
    sessionWriter: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
      cancel: async () => ({ kind: 'committed' as const, value: undefined }),
      rename: async (_sessionId: string, title: string) => ({ kind: 'committed' as const, value: { title } }),
      refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }),
    },
    cwd: '/ws',
    sessionCwd: () => '/ws',
    imageStore: new DraftImageStore(),
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    prepareDraftMessage: async (text) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never,
    signal: new AbortController().signal,
    switchSession: async () => undefined,
    transitionTo: async <T>(steps: { target?: { id: string; header?: { cwd?: string } }; prepare?: () => Promise<void> | void; create: () => Promise<T> }) => {
      await steps.prepare?.()
      return { ok: true, next: await steps.create() }
    },
    currentPreset: () => undefined,
    get pendingPreset() { return undefined },
    set pendingPreset(_id: string | undefined) {},
    get effectivePresetId() { return undefined },
    awaitPendingDefaultWrite: async () => {},
    trackDefaultWrite: () => {},
    get defaultIntentOutcome() { return undefined },
    setModelSelectionPending: () => {},
    reconcileDefaultIntent: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => {},
    progressUpdatesState: { mode: 'milestones' }, responseStyleState: { style: 'default' }, gitAttributionState: { mode: 'off' },
    displayPreset: () => 'full' as const, setDisplayPreset: () => ({ kind: 'unchanged' as const, preset: 'full' as const }),
    setNotificationMode: () => {}, currentNotificationMode: () => 'unfocused', currentNotificationMethod: () => 'auto',
    setTerminalProgressMode: () => {}, setNotificationMethod: () => {},
    updateWelcomeCard: () => {},
    openJobView: () => {},
    openTasksBrowser: () => {}, openScheduleWorkspace: () => ({ kind: 'success' } as const), createPluginManagerPage: () => undefined,
    openRewindPicker: () => {},
    sessionTransitionPending: () => false,
    withSessionTransition: async <T>(task: () => T | Promise<T>) => task(),
    withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>) => task(),
    withPromptAdmission: async <T>(_agent: unknown, _line: string, task: () => T | Promise<T>) => task(),
    enterView: async () => {},
    requestExit: () => {},
    // The minimal REAL extension registries: these cases exercise the static
    // settings rows, not extension contributions.
    extensions: (options.extensions ?? { themes: new ThemeRegistry(), settings: new SettingsRegistry() }) as never,
    exit: () => {},
  }
  const installed = registerTuiCommandsWithDirectSeams(runner)
  // Run ANY registered command (`/settings` and the host-claim cases use it).
  const runCommand = async (name: string, rawInput = ''): Promise<unknown> => {
    const found = commands.defs.find(entry => entry.name === name)
    assert.ok(found?.handler !== undefined, `${name} handler missing`)
    return (found!.handler as (inv: { commandId: string; agent: never; rawInput: string; signal: AbortSignal }) => unknown)({
      commandId: CommandId('cmd-test-1'),
      agent: undefined as never,
      rawInput,
      signal: new AbortController().signal,
    })
  }
  const view = async (): Promise<string> => {
    await vt.waitForRender()
    return vt.getViewport().join('\n')
  }
  return { vt, app, ctx, runCommand, view, settings, installed, commands, registered: commands.defs.map(def => def.name) }
}

test('only the winner stamped with THIS surface\'s mirror id is subtracted', () => {
  const t = setup()
  try {
    // The Direct compatibility mirror for /status carries the stamped
    // provenance id and is therefore NOT Host origin.
    const mirror = t.commands.defs.find(def => def.name === 'status')
    assert.ok(mirror?.definitionId !== undefined,
      'the Direct Host mirror carries the stamped provenance id')
    assert.equal(t.installed.hostCatalogResolves('status'), false,
      'a mirrored name is not Host origin')
    assert.equal(t.installed.hostOriginClaimOf({ name: 'status' }), undefined,
      'no Host-origin line claim for a mirrored name')
    // A GENUINE Host command now takes the same name (its own identity — no
    // stamped id). The effective winner is genuine Host authority: a
    // name-based subtraction would have wrongly removed it (the R6-1 bug).
    t.commands.defs.push({
      name: 'status',
      handler: () => ({ kind: 'success' }),
      input: { hint: '<x>', attachments: true },
    })
    t.ctx.emit('commands/change')
    assert.equal(t.installed.hostCatalogResolves('status'), true,
      'the genuine Host winner IS Host origin — a name alone never subtracts it')
    assert.deepEqual(t.installed.hostOriginClaimOf({ name: 'status' }), { claimed: true, attachments: true },
      'the origin claim reads the WINNING Host descriptor, never the mirror underneath')
  } finally {
    t.app.stop()
  }
})

test('the sessionless origin derives from the PURE Host view; the advertised union may differ', () => {
  const t = setup()
  try {
    // A genuine Host /export declares attachments; the TUI's own Client
    // definition of the same name declares none. In the OLD sessionless
    // merge the Client definition overwrote the Host descriptor.
    t.commands.defs.push({
      name: 'export',
      handler: () => ({ kind: 'success' }),
      input: { hint: '<path>', attachments: true },
    })
    t.ctx.emit('commands/change')
    // The ADVERTISED union (completion/advertised-miss semantics) still lets
    // the Client definition overwrite the Host one — this is exactly why the
    // sibling gates had to move off it.
    assert.deepEqual(t.installed.hostClaimOf({ name: 'export' }), { claimed: true, attachments: false },
      'the advertised union is contaminated by the same-name Client descriptor')
    // The origin view keeps the genuine Host declaration.
    assert.deepEqual(t.installed.hostOriginClaimOf({ name: 'export' }), { claimed: true, attachments: true },
      'the origin view keeps the WINNING Host attachment declaration (never Client synthesis)')
  } finally {
    t.app.stop()
  }
})

test('every command registerTuiCommands registers is in LOCAL_COMMANDS', () => {
  // A future TUI command added to commands.ts but forgotten in the local
  // set would silently steer under busyEnter=steer instead of executing.
  const t = setup()
  for (const name of t.registered) {
    assert.ok(LOCAL_COMMANDS.has(name), `registered command ${name} must be local`)
  }
  t.app.stop()
})

test('resolveSubmitDelivery: /skill <name> with args follows the policy; the bare usage-only command does not (review finding)', () => {
  const withArgs = resolveSubmitDelivery({ name: 'skill', rawInput: 'grilling [image #1 (800×600)]' }, true, 'enter', 'steer')
  assert.equal(withArgs, 'steer', '/skill <name> [image ...] is agent input while running')
  const bare = resolveSubmitDelivery({ name: 'skill', rawInput: '' }, true, 'enter', 'steer')
  assert.equal(bare, 'queue', 'the bare /skill usage-only command stays local')
  const idle = resolveSubmitDelivery({ name: 'skill', rawInput: 'grilling x' }, false, 'enter', 'steer')
  assert.equal(idle, 'queue', 'idle never steers')
})

test('hostClaimOf claims the LINE an advertised host command owns, never a skill wrapper (PR115-fix problem 1)', () => {
  const t = setup()
  // A Host command (e.g. /compact) registered by the Host WITHOUT an input
  // descriptor is execute-kind: it claims the BARE token only, exactly like
  // the DSH client's `matchEnter` decision table.
  t.commands.service.register({ name: 'compact', handler: () => ({ kind: 'success' }) })
  t.installed.installSnapshot({ commands: [], scopedCommands: [], skills: [], issues: [] })
  assert.deepEqual(t.installed.hostClaimOf({ name: 'compact', rawInput: '' }), { claimed: true, attachments: false },
    'the bare token of an advertised Host command must be claimed')
  assert.deepEqual(t.installed.hostClaimOf({ name: 'compact', rawInput: ' extra' }), { claimed: false },
    'an argued line of an execute-kind command is NOT a command invocation')
  // A leadingInput descriptor claims its argued line too.
  t.commands.service.register({ name: 'goal', handler: () => ({ kind: 'success' }), input: { hint: '<objective>' } })
  t.installed.installSnapshot({ commands: [], scopedCommands: [], skills: [], issues: [] })
  assert.deepEqual(t.installed.hostClaimOf({ name: 'goal', rawInput: ' ship it' }), { claimed: true, attachments: false },
    'a leadingInput command claims its argued line (without an attachment declaration)')
  // A TUI-owned skill wrapper is advertised too, but it is an agent-facing
  // invocation — never a Host-command claim.
  t.installed.installSnapshot({
    commands: [],
    scopedCommands: [],
    skills: [{ name: 'grilling', description: 'a skill' }],
    issues: [],
  })
  assert.equal(t.installed.hostClaimOf({ name: 'grilling', rawInput: ' args' }), undefined,
    'a TUI-owned skill wrapper must never be claimed as a Host command')
  // The claim is catalog-driven: a name absent from the effective catalog
  // is not claimed (it keeps the ordinary prompt semantics).
  assert.equal(t.installed.hostClaimOf({ name: 'not-a-command', rawInput: '' }), undefined,
    'an unadvertised name must not be claimed')
  t.app.stop()
})

test('hostClaimOf keeps HOST AUTHORITY: a client contribution never removes a host claim', () => {
  // A client command contribution only ADDS a client-owned name. When the
  // host catalog resolves the same name, the host command keeps its claim —
  // upstream's candidate synthesis fails loud on the collision instead of
  // shadowing, so the dispatch can never downgrade it to a prompt.
  const contributions = new Map<string, { name: string }>([
    ['deploy', { name: 'deploy' }],
    ['panel', { name: 'panel' }],
  ])
  const t = setup({
    extensions: {
      commands: { find: (name: string) => contributions.get(name) },
    },
  })
  t.commands.service.register({ name: 'deploy', handler: () => ({ kind: 'success' }), input: { hint: '<target>' } })
  t.commands.service.register({ name: 'compact', handler: () => ({ kind: 'success' }) })
  t.installed.installSnapshot({ commands: [], scopedCommands: [], skills: [], issues: [] })
  assert.deepEqual(t.installed.hostClaimOf({ name: 'deploy', rawInput: ' prod' }), { claimed: true, attachments: false },
    'a host command keeps its claim even when a client contribution shares the name')
  assert.deepEqual(t.installed.hostClaimOf({ name: 'compact', rawInput: '' }), { claimed: true, attachments: false },
    'a real Host command stays claimed')
  assert.equal(t.installed.hostClaimOf({ name: 'panel', rawInput: '' }), undefined,
    'a client-only name is not a host claim (it never entered the host list)')
  t.app.stop()
})
