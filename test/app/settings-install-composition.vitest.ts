/**
 * The Settings service-install confirmation through the production composition.
 *
 * F1 Path 1 (A05): a real application-composition chain from the Settings
 * command's OWN confirmation to the production admin sink — the official
 * `DirectConfigPort` Verified save, the verified `direct → daemon` follow-up, its
 * explicit install confirmation, and the composition-bound `ProfileDaemonAdmin`
 * reaching `runDaemonControl('install')` with the correct Profile identity. This
 * drives the REAL `commitBackendStartup` decision (not a handwritten
 * `admin.run('install')`). The safe path (`Not now`) performs zero manager IO.
 *
 * Evidence: real Direct config adapter + production command decision + production
 * admin port (L5 composition). The OS manager install itself is the Linux/macOS
 * lane's post-proof.
 * @module @xmoon76/dsh-pi-tui/settings-install-composition.test
 */

import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'

import { createSettingsCommands } from '../../src/tui/commands/settings.ts'
import { SettingsWorkspacePanel } from '../../src/tui/panels/settings-workspace-panel.ts'
import { DirectConfigPort, type HostContextLike } from '../../src/runtime/direct/config-direct.ts'
import {
  createProfileDaemonAdmin,
  profileDaemonAdminRun,
  resolveDirectDaemonAdminProfile,
  type ProfileDaemonAdminVerb,
} from '../../src/app/remote-process/local-profile-daemon-admin.ts'
import type { DaemonControlDeps, DaemonControlProfile, DaemonControlResult } from '../../src/app/remote-process/local-daemon-control.ts'
import { inspectInstalledProfileScope } from '../../src/app/remote-process/local-scope.ts'
import {
  buildUnitName,
  collectUnitFacts,
  inspectOwnedProfileUnit,
  type SystemctlResult,
} from '../../src/app/remote-process/local-host-manager.ts'
import {
  buildLaunchdLabel,
  inspectOwnedLaunchdUnit,
  launchdPlistName,
  type LaunchctlResult,
} from '../../src/app/remote-process/local-host-launchd.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

/** A faithful revision-tracked in-memory `SettingsServiceLike` (describe/mutate). */
function settingsService(initial: { backend: string }, revision = 1) {
  let value: Record<string, unknown> = { ...initial }
  let user: Record<string, unknown> = {}
  let rev = revision
  let mutationCount = 0
  return {
    describe: () => [{ ns: 'tui-startup', value: { ...value }, user: { ...user }, revision: rev }],
    mutate: async (_ns: string, ops: readonly { op: string; path: readonly string[]; value: unknown }[]) => {
      mutationCount += 1
      for (const op of ops) {
        if (op.op === 'set') { value = { ...value, [op.path.join('.')]: op.value }; user = { ...user, [op.path.join('.')]: op.value } }
      }
      rev += 1
    },
    mutateCount: () => mutationCount,
  }
}

/** The panel's painted Backend row. The edit's generation MUST be the SAME Host
 *  settings-authority object the real Direct port reads (the service identity),
 *  otherwise the generation-addressed Change entry correctly refuses it. */
function panelSnapshot(generation: object): any {
  return {
    configReadiness: 'ready',
    capturedAt: 0,
    rows: [{
      id: 'startup-backend',
      category: 'general',
      label: 'Backend',
      summary: 'Direct',
      value: 'Direct',
      scope: 'DSH Host profile · next cold launch',
      freshness: 'ready',
      description: 'Which backend a new launch runs',
      edit: {
        field: 'startup-backend',
        primary: 'persisted',
        runtime: 'Applies on next launch; current TUI/Host remains unchanged',
        persisted: 'Direct',
        revision: 1,
        generation,
        options: [
          { value: 'Direct', label: 'Direct', available: true, current: true },
          { value: 'Daemon', label: 'Daemon', available: true, current: false },
        ],
      },
    }],
  }
}

function host(services: Record<string, unknown>): HostContextLike {
  return { get: name => services[name], on: (() => false) as unknown as HostContextLike['on'] }
}

/** Build the real composition: official Direct config + production admin port +
 *  the production Settings panel and command handlers. */
function buildComposition(t: TestContext) {
  const life = testLifecycle({ after: t.onTestFinished })
  const accountHome = life.tempDir('p1-acct-')
  const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
  const root = life.tempDir('p1-')
  const packageRoot = join(root, 'packages', 'bundle')
  const dir = join(root, 'profiles', 'profile-a')
  mkdirSync(join(packageRoot, 'dist'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.5.7' }))
  writeFileSync(join(packageRoot, 'dist', 'local-client.mjs'), 'export {}\n')
  writeFileSync(join(packageRoot, 'dist', 'local-host.mjs'), 'process.exit(0)\n')
  mkdirSync(join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  writeFileSync(join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  mkdirSync(join(dir, 'node_modules', '@xmoon76'), { recursive: true })
  symlinkSync(packageRoot, join(dir, 'node_modules', '@xmoon76', 'dsh-pi-tui'), 'dir')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'profile-a' }))
  const profile = resolveDirectDaemonAdminProfile({ name: 'profile-a', dir, home: root, installAnchor: join(root, 'anchor', 'node_modules', '@deepseek-ai', 'dsh', 'package.json') })!
  const expected = inspectInstalledProfileScope({ dshHome: profile.home, profileDir: profile.dir, packageRoot: profile.packageRoot, dshVersion: profile.dshVersion })
  const unitDir = join(accountHome, '.config', 'systemd', 'user')
  const unitName = buildUnitName(profile.name, expected.scopeId)
  const unitPath = join(unitDir, unitName)
  const label = buildLaunchdLabel(expected.scopeId)
  const definitionPath = platform === 'linux'
    ? unitPath
    : join(accountHome, 'Library', 'LaunchAgents', launchdPlistName(expected.scopeId))
  const uid = process.getuid?.() ?? 1000
  const managerCalls: string[][] = []
  let loaded = false
  const systemctl = async (args: readonly string[]): Promise<SystemctlResult> => {
    managerCalls.push([...args])
    if (args.includes('UnitPath')) return { kind: 'exited', code: 0, stdout: unitDir, stderr: '' }
    if (args.includes('daemon-reload')) {
      loaded = true
      return { kind: 'exited', code: 0, stdout: '', stderr: '' }
    }
    if (args.includes('show')) {
      return {
        kind: 'exited',
        code: 0,
        stdout: [
          `LoadState=${loaded ? 'loaded' : 'not-found'}`,
          'ActiveState=inactive',
          `FragmentPath=${loaded ? unitPath : ''}`,
          'DropInPaths=',
          'MainPID=0',
          'UnitFileState=disabled',
          '',
        ].join('\n'),
        stderr: '',
      }
    }
    throw new Error(`unexpected systemctl call: ${JSON.stringify(args)}`)
  }
  const launchctl = async (args: readonly string[]): Promise<LaunchctlResult> => {
    managerCalls.push([...args])
    if (args[0] === 'print' && args[1] === `gui/${String(uid)}`) {
      return { kind: 'exited', code: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'print' && args[1] === `gui/${String(uid)}/${label}`) {
      return { kind: 'exited', code: 113, stdout: '', stderr: '' }
    }
    throw new Error(`unexpected launchctl call: ${JSON.stringify(args)}`)
  }
  let recordReads = 0
  let authentications = 0
  const deps: DaemonControlDeps = {
    platform,
    ...(platform === 'linux' ? { unitDir, systemctl } : {}),
    ...(platform === 'darwin' ? { darwinAccountHome: accountHome, launchctl } : {}),
    readRecord: () => { recordReads += 1; return undefined },
    inspectProcess: () => { throw new Error('install must not inspect a Host process') },
    authenticate: async () => { authentications += 1; throw new Error('install must not authenticate a Host') },
  }
  const observed: Array<{ verb: ProfileDaemonAdminVerb; profile: DaemonControlProfile; result?: DaemonControlResult }> = []
  const admin = createProfileDaemonAdmin(profile, {
    run: async verb => {
      const entry: { verb: ProfileDaemonAdminVerb; profile: DaemonControlProfile; result?: DaemonControlResult } = { verb, profile }
      observed.push(entry)
      const result = await profileDaemonAdminRun(profile, deps)(verb)
      entry.result = result
      return result
    },
  })
  const verifiedDefinition = (): { name: string; path: string; content: string } | undefined => {
    if (platform === 'linux') {
      const definition = inspectOwnedProfileUnit(expected, profile.name, unitDir)
      return definition.kind === 'owned'
        ? { name: definition.unitName, path: definition.filePath, content: definition.content }
        : undefined
    }
    const facts = {
      ...collectUnitFacts({
        scope: expected,
        hostEntryPath: join(profile.packageRoot, 'dist', 'local-host.mjs'),
        dshAnchor: profile.installAnchor,
        profile: profile.name,
      }),
      scopeDir: expected.dir,
    }
    const definition = inspectOwnedLaunchdUnit(facts, { accountHome })
    return definition.kind === 'owned'
      ? { name: definition.unit.label, path: definition.unit.filePath, content: definition.unit.content }
      : undefined
  }
  const service = settingsService({ backend: 'direct' }, 1)
  const config = new DirectConfigPort(host({ settings: service }), undefined, () => undefined)
  let livePanel: SettingsWorkspacePanel | undefined
  const committed = Promise.withResolvers<void>()
  const installed = Promise.withResolvers<void>()
  const app: any = {
    isDisposed: () => false, requestRender: () => {}, notify: () => {},
    openSettingsWorkspace: (_spec: any, options: any) => {
      // The production panel class with the SAME options `settings.ts`
      // produced: `onBackendServiceInstall` is passed through unchanged (only
      // `onCommit` needs the panel's settle adapter, exactly like TuiApp).
      livePanel = new SettingsWorkspacePanel({ readSnapshot: () => panelSnapshot(service) }, {
        rows: () => 60,
        columns: () => 120,
        requestRender: () => {},
        notice: () => undefined,
        aboutVersionFacts: { tui: '0.5.7', dsh: '0.2.2-rc.5' },
        onClose: () => {},
        onCopy: () => {},
        onCommit: (request: any, settle: any) => {
          void Promise.resolve(options.onCommit(request)).then(result => { settle(result); committed.resolve() }, error => {
            settle({ outcome: 'not-saved', reason: error instanceof Error ? error.message : String(error) })
            committed.resolve()
          })
        },
        ...(options.onBackendServiceInstall === undefined ? {} : { onBackendServiceInstall: (settle: any) => options.onBackendServiceInstall((result: any) => { settle(result); installed.resolve() }) }),
      }, { initialRowId: 'startup-backend' })
      return { close: () => {}, release: () => {} }
    },
    openModelsWorkspace: () => ({ close: () => {} }), openAccountWorkspace: () => ({ close: () => {} }), openAuthWorkspace: () => ({ close: () => {} }),
  }
  const runner: any = {
    config, backendKind: 'direct', profileDaemonAdmin: admin,
    recordBackendExitTransition: () => {},
    diag: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    currentSessionId: undefined, captureLiveSessionScope: () => undefined, isSessionScopeCurrent: () => true,
    subscribeSessionScopeInvalidation: (() => undefined) as any, signal: undefined, copyToClipboard: async () => {},
    catalog: { commands: [], skills: [] }, clientCommands: {},
    policy: { readSnapshot: () => ({ kind: 'checking' }), subscribe: () => () => {} }, sessionPolicyGeneration: () => undefined,
    acpAccess: { getStatus: async () => ({ kind: 'unavailable' }), currentGeneration: () => undefined }, cuaAccess: { available: () => false },
    pluginManager: {}, createPluginManagerPage: () => ({ isDisposed: () => true }),
    extensions: { settings: { snapshot: () => ({ revision: 0, rows: [] }) } }, mcpServers: { snapshot: () => ({ revision: 0, rows: [] }) },
    tuiSettings: undefined, currentNotificationMethod: () => 'terminal', currentNotificationMode: () => 'all',
    setNotificationMethod: async () => {}, setNotificationMode: async () => {}, currentPreset: () => undefined,
    currentSessionRouting: () => undefined, currentSessionStats: () => undefined, sessionCwd: () => undefined, sessionReader: undefined,
    displayPreset: () => 'full' as const, setDisplayPreset: () => ({ kind: 'unchanged' as const, preset: 'full' as const }),
    setTerminalProgressMode: async () => {}, setSessionApprovalPolicy: async () => {}, refreshStatus: () => {},
    forceContextMeasurementResult: () => undefined, gitAttributionState: () => undefined, progressUpdatesState: () => undefined, applyFooterSettings: () => {},
  }
  const registrars = createSettingsCommands({
    runner, app, registerOne: () => {}, registerTuiCommand: () => {}, detach: (_n, fn) => { void fn },
    recordExtensionError: () => {}, clearExtensionError: () => {}, captureExtensionHealthRef: (() => undefined) as any,
  })
  registrars.openPluginsWorkspace()
  return {
    committed: committed.promise,
    installed: installed.promise,
    state: () => config.backendStartupPreference.read(),
    observed,
    expected,
    profile,
    platform,
    unitName,
    label,
    definitionPath,
    verifiedDefinition,
    managerCalls,
    hostReads: () => ({ recordReads, authentications }),
    panel: () => livePanel,
    mutations: () => service.mutateCount(),
  }
}

const stripAnsi = (line: string): string => line.replace(/\x1b\[[0-9;]*m/gu, '').trimEnd()
const panelText = (panel: SettingsWorkspacePanel): string => panel.render(120).map(stripAnsi).join('\n')

/** Paint one frame (the painted risk grant needs a real render), then send a key. */
function pressPanel(panel: SettingsWorkspacePanel, key: string): void {
  panel.render(120)
  panel.handleInput(key)
}

/** Drive the real panel from the Backend row to the verified install follow-up. */
async function driveToFollowUp(panel: SettingsWorkspacePanel, committed: Promise<void>): Promise<void> {
  pressPanel(panel, '\r') // Backend row -> Detail, the value choice opens
  pressPanel(panel, '\x1b[B') // move the candidate to Daemon
  pressPanel(panel, '\r') // Confirm -> production commit
  await committed
  assert.match(panelText(panel), /Optional OS supervision/u, 'the verified commit painted the follow-up')
  // The grant is earned by a PAINTED frame that contains the whole risk block.
  panel.render(120)
}

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('the real Settings panel confirmation installs exactly one verified definition', async t => {
  const c = buildComposition(t)
  const panel = c.panel()
  assert.ok(panel !== undefined, 'the production SettingsWorkspacePanel was mounted')
  await driveToFollowUp(panel, c.committed)
  assert.equal(c.state()?.backend, 'daemon', 'the DirectConfigPort readback confirms the new preference')
  assert.equal(c.mutations(), 1)
  assert.equal(c.observed.length, 0, 'the preference save itself never installs')
  assert.equal(c.managerCalls.length, 0)
  assert.equal(c.verifiedDefinition(), undefined)
  // Tab moves the focus to `Install service`; Enter is the ONE confirmation.
  // The install only reaches the sink when the panel's painted risk+action
  // grant is true (a refused grant is proven by the short-viewport test).
  pressPanel(panel, '\t')
  pressPanel(panel, '\r')
  await c.installed
  assert.equal(c.observed.length, 1, `exactly one install reached the real control plane: ${JSON.stringify(c.observed)}`)
  const observed = c.observed[0]!
  assert.equal(observed.verb, 'install')
  assert.equal(observed.profile, c.profile)
  assert.ok(observed.result !== undefined)
  assert.equal(observed.result.code, 0, observed.result.stderr)
  assert.equal(observed.result.stderr, '')
  assert.match(panelText(panel), /Service installed \(or already owned\)/u)
  const definition = c.verifiedDefinition()
  assert.ok(definition !== undefined, 'the confirmed panel action produced one real verified definition')
  assert.equal(definition.path, c.definitionPath)
  assert.ok(definition.content.includes(c.expected.scopeId))
  assert.equal(observed.result.stdout, `profile=${c.profile.name}\nunit=${definition.name}\n`)
  assert.ok(c.managerCalls.length > 0, 'the install reaches the native manager boundary')
  assert.ok(c.managerCalls.every(args => !args.some(arg => ['start', 'enable', 'bootstrap', 'kickstart'].includes(arg))),
    'optional supervision installation must not start or enable the Host')
  assert.deepEqual(c.hostReads(), { recordReads: 0, authentications: 0 })
})

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('the real panel `Not now` performs zero install or manager action and no extra settings write', async t => {
  const c = buildComposition(t)
  const panel = c.panel()
  assert.ok(panel !== undefined)
  await driveToFollowUp(panel, c.committed)
  assert.equal(c.state()?.backend, 'daemon')
  const writesBefore = c.mutations()
  assert.equal(writesBefore, 1)
  pressPanel(panel, '\r') // Enter on the default `Not now`
  assert.deepEqual(c.observed, [], 'Not now never reaches the admin run boundary')
  assert.deepEqual(c.managerCalls, [], 'Not now never queries the native manager')
  assert.equal(c.verifiedDefinition(), undefined, 'Not now never writes a service definition')
  assert.equal(c.mutations(), writesBefore, 'Not now performs no additional settings write')
  assert.equal(c.state()?.backend, 'daemon', 'Not now preserves the verified preference')
  assert.deepEqual(c.hostReads(), { recordReads: 0, authentications: 0 })
  assert.doesNotMatch(panelText(panel), /Optional OS supervision/u)
})
