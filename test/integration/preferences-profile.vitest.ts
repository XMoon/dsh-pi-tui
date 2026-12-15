/**
 * M6 PR-A — the canonical `pi-tui-preferences` row over the REAL DSH
 * configuration plane.
 *
 * ```text
 * real Loader root Include over a disposable profile + bundle
 *   -> production src/app/config/preferences.ts row (ACTIVE, form hidden)
 *   -> official SettingsForms.mutate / ConfigEditor.edit
 *   -> profile USER cordis.patch.yml write
 *   -> a NEW Host cold boot reads value/user from the SAME profile
 * ```
 *
 * FIXTURE MANIFEST
 * - REAL: the Loader root Include, ConfigEditor, SettingsForms, the production
 *   canonical preference row, the production Direct settings adapter and the
 *   production Host migration.
 * - STAND-INS: none on these paths (the row performs no work).
 * - ABSENT: a model turn, a Remote Client, the real user DSH_HOME and a real
 *   DSH CLI process (the real-process qualification lives in the R0 spike and
 *   the split-process smoke).
 *
 * @module @xmoon76/dsh-pi-tui/test/integration/preferences-profile
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { parse as parseYaml } from 'yaml'
import { DirectTuiSettings, type TuiConfigRefs } from '../../src/runtime/direct/tui-settings-direct.ts'
import {
  migrateProfileTuiPreferences,
  TuiPreferencesMigrationError,
  type ProfileConfigEditorLike,
} from '../../src/app/config/profile-preferences-migration.ts'
import {
  mountPreferencesSettingsPlane,
  PREFERENCES_ROW_ID as ROW_ID,
  type PreferencesPlaneOptions,
} from '../support/preferences-plane.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

interface Plane {
  readonly ctx: Context
  readonly profileDir: string
  readonly patchPath: string
  dispose(): Promise<void>
}

/** The official Settings surface as this suite observes it. */
interface RealSettingsForms {
  describe(): readonly {
    ns: string
    value?: unknown
    user?: unknown
    revision?: number
    autoGenerate?: boolean
    schema?: unknown
  }[]
  mutate(
    ns: string,
    ops: readonly { op: 'set'; path: readonly string[]; value: unknown }[],
    revision?: number,
  ): Promise<unknown>
}

function settingsOf(ctx: Context): RealSettingsForms {
  return (ctx as unknown as { settings: RealSettingsForms }).settings
}

function descriptorOf(ctx: Context) {
  return settingsOf(ctx).describe().find(entry => entry.ns === ROW_ID)
}

function descriptorByNs(ctx: Context, ns: string) {
  return settingsOf(ctx).describe().find(entry => entry.ns === ns)
}

async function bootPlane(life: TestLifecycle, root: string, options: PreferencesPlaneOptions = {}): Promise<Plane> {
  const ctx = new Context()
  await ctx.plugin(Loader)
  const plane = await mountPreferencesSettingsPlane(ctx, root, options)
  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    await ctx.fiber.dispose()
  }
  life.defer(dispose)
  return { ctx, profileDir: plane.profileDir, patchPath: plane.patchPath, dispose }
}

/** The canonical form's schema field names from the schemastery refs JSON. */
function formFields(schema: unknown): readonly string[] {
  const document = schema as { uid?: number; refs?: Record<string, { dict?: Record<string, unknown> }> }
  const root = document.refs?.[String(document.uid)]
  return Object.keys(root?.dict ?? {})
}

test('the canonical row is ACTIVE with a hidden auto page and the complete 21-field schema', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const plane = await bootPlane(life, life.tempDir('prefs-default-'))
  const descriptor = descriptorOf(plane.ctx)
  assert.ok(descriptor !== undefined, 'the ACTIVE canonical row must project a Settings section')
  assert.equal(descriptor.autoGenerate, false, 'the row hides its auto-generated page')
  assert.equal(typeof descriptor.revision, 'number', 'the official revision fence is real')
  assert.equal(Object.keys(descriptor.value ?? {}).length, 19,
    'the effective projection carries the 19 always-defaulted fields (two raw fields stay absent)')
  assert.equal((descriptor.value as { displayPreset?: string }).displayPreset, 'compact',
    'the real default profile resolves to Compact')
  assert.deepEqual(descriptor.user, {}, 'the default profile owns no USER override')
  assert.deepEqual(formFields(descriptor.schema), [
    'theme', 'iconStyle', 'footer', 'footerFallbackMode', 'footerLayout',
    'footerCustomItems', 'footerCommand', 'fullscreen', 'busyEnter',
    'localShellSandbox', 'homeEndKeys', 'displayPreset', 'progressUpdates',
    'gitAttribution', 'responseStyle', 'notificationMode', 'notificationMethod',
    'terminalProgress', 'wheelScrollLines', 'keybindings',
    'legacySettingsMigrationVersion',
  ], 'the form exposes the 20 preferences plus the internal marker')
  assert.equal((plane.ctx as unknown as { piTuiPreferences?: unknown }).piTuiPreferences !== undefined, true,
    'the row publishes the canonical service')
})

test('the Direct adapter writes the canonical USER row and a cold Host reads the same committed profile', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-persist-')
  const first = await bootPlane(life, root, { resetUserDocument: true })
  const adapter = new DirectTuiSettings(
    (first.ctx as unknown as { piTuiPreferences: TuiConfigRefs }).piTuiPreferences,
    settingsOf(first.ctx),
  )
  assert.equal(adapter.get().displayPreset, 'compact')
  await adapter.replace({ ...adapter.get(), theme: 'dark', terminalProgress: 'off' })
  assert.equal(adapter.get().theme, 'dark')
  assert.equal(adapter.get().terminalProgress, 'off')
  const after = descriptorOf(first.ctx)
  assert.deepEqual(after?.user, { theme: 'dark', terminalProgress: 'off' },
    'only changed fields are pinned, not inherited/default values')
  const document = parseYaml(readFileSync(first.patchPath, 'utf8')) as Array<Record<string, unknown>>
  const row = document.find(candidate => candidate.id === ROW_ID)
  assert.ok(row !== undefined)
  assert.equal(Object.hasOwn(row, 'insert'), false)
  assert.deepEqual(row.config, { theme: 'dark', terminalProgress: 'off' })
  await first.dispose()
  const second = await bootPlane(life, root)
  const cold = new DirectTuiSettings(
    (second.ctx as unknown as { piTuiPreferences: TuiConfigRefs }).piTuiPreferences,
    settingsOf(second.ctx),
  )
  assert.deepEqual(descriptorOf(second.ctx)?.user, { theme: 'dark', terminalProgress: 'off' })
  assert.equal(cold.get().theme, 'dark')
  assert.equal(cold.get().terminalProgress, 'off')
})

test('a row disabled by composition is honestly absent and refuses writes', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-disabled-')
  // The fixture layout is written once; create it disabled.
  const ctx = new Context()
  await ctx.plugin(Loader)
  const plane = await mountPreferencesSettingsPlane(ctx, root, { disabledRow: true })
  life.defer(() => ctx.fiber.dispose())
  assert.equal(descriptorOf(ctx), undefined, 'a non-ACTIVE row contributes no writable Settings section')
  await assert.rejects(
    () => settingsOf(ctx).mutate(ROW_ID, [{ op: 'set', path: ['theme'], value: 'dark' }], undefined),
    /No configurable plugin entry/u,
  )
  assert.equal((ctx as unknown as { piTuiPreferences?: unknown }).piTuiPreferences, undefined,
    'no canonical service is published by a disabled row')
  assert.equal(readFileSync(plane.patchPath, 'utf8'), '[]\n', 'the refused write never touches the profile')
})

test('a command-line overlay override is refused by the official ConfigEditor and leaves the profile byte-identical', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-override-')
  const plane = await bootPlane(life, root, {
    resetUserDocument: true,
    overlay: [{ id: ROW_ID, config: { theme: 'light' } }],
  })
  const before = descriptorOf(plane.ctx)
  assert.ok(before !== undefined)
  const bytes = readFileSync(plane.patchPath)
  await assert.rejects(
    () => settingsOf(plane.ctx).mutate(ROW_ID, [{ op: 'set', path: ['theme'], value: 'dark' }], before.revision),
    /overridden by a home patch or command-line overlay/u,
  )
  assert.ok(readFileSync(plane.patchPath).equals(bytes), 'the refused write leaves the profile unchanged')
})

test('a home patch override is writable through the official ConfigEditor while the profile USER patch stays unchanged', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-home-patch-')
  const homePath = join(root, 'cordis.patch.yml')
  const plane = await bootPlane(life, root, {
    resetUserDocument: true,
    homePatch: [{ id: ROW_ID, config: { theme: 'light' } }],
  })
  const before = descriptorOf(plane.ctx)
  assert.ok(before !== undefined)
  assert.equal((before.value as { theme?: string }).theme, 'light')
  assert.deepEqual(before.user, { theme: 'light' })
  const profileBytes = readFileSync(plane.patchPath)
  await settingsOf(plane.ctx).mutate(ROW_ID, [{ op: 'set', path: ['theme'], value: 'dark' }], before.revision)
  const after = descriptorOf(plane.ctx)
  assert.equal((after?.value as { theme?: string } | undefined)?.theme, 'dark', 'the home patch write takes effect')
  assert.ok(readFileSync(plane.patchPath).equals(profileBytes), 'the profile USER patch stays byte-identical')
  const home = parseYaml(readFileSync(homePath, 'utf8')) as Array<{ id?: string; config?: { theme?: string } }>
  assert.equal(home.find(row => row.id === ROW_ID)?.config?.theme, 'dark', 'the official edit lands in the home patch')
})

test('the Host migration writes the canonical USER row under the real profile lock and leaves legacy rows untouched', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-migration-')
  const legacyRow = {
    id: 'tui-app',
    name: '@xmoon76/dsh-pi-tui',
    config: { sessionId: '', theme: 'dark', responseStyle: 'concise' },
  }
  const plane = await bootPlane(life, root, { resetUserDocument: true, userRows: [legacyRow] })
  const settings = settingsOf(plane.ctx)
  const report = await migrateProfileTuiPreferences({
    patchPath: plane.patchPath,
    configEditor: (plane.ctx as unknown as { configEditor: ProfileConfigEditorLike }).configEditor,
    forms: settings,
    home: root,
    resolvePreset: async () => {},
    diag: { warn: () => {}, info: () => {} },
  })
  assert.equal(report.status, 'migrated')
  const canonical = descriptorOf(plane.ctx)
  assert.deepEqual(canonical?.user, {
    theme: 'dark', responseStyle: 'concise', legacySettingsMigrationVersion: 2,
  }, 'the canonical row carries every migrated explicit value plus marker 2')
  const document = parseYaml(readFileSync(plane.patchPath, 'utf8')) as Array<Record<string, unknown>>
  assert.deepEqual(document.find(row => row.id === 'tui-app'), legacyRow,
    'the retired Direct row is preserved byte-for-byte for downgrade/diagnosis')
  assert.ok(document.some(row => row.id === ROW_ID), 'the canonical USER row is committed')

  const retry = await migrateProfileTuiPreferences({
    patchPath: plane.patchPath,
    configEditor: (plane.ctx as unknown as { configEditor: ProfileConfigEditorLike }).configEditor,
    forms: settings,
    home: root,
    resolvePreset: async () => {},
    diag: { warn: () => {}, info: () => {} },
  })
  assert.equal(retry.status, 'current', 'marker 2 makes a retry a pure read')
})

test('a profile with no USER patch is an empty source and the canonical write creates it', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-no-user-patch-')
  const plane = await bootPlane(life, root, { resetUserDocument: true })
  rmSync(plane.patchPath)
  assert.equal(existsSync(plane.patchPath), false,
    'the test must exercise the supported absent-USER-patch input, not a pre-created []')
  const report = await migrateProfileTuiPreferences({
    patchPath: plane.patchPath,
    configEditor: (plane.ctx as unknown as { configEditor: ProfileConfigEditorLike }).configEditor,
    forms: settingsOf(plane.ctx),
    home: root,
    resolvePreset: async () => {},
    diag: { warn: () => {}, info: () => {} },
  })
  assert.ok(report.status === 'absent' || report.status === 'migrated', `unexpected migration report ${JSON.stringify(report.status)}`)
  assert.equal(existsSync(plane.patchPath), true, 'the official edit creates the USER patch')
  const canonical = descriptorOf(plane.ctx)
  assert.deepEqual(canonical?.user, { legacySettingsMigrationVersion: 2 }, 'defaults are never pinned')
  const cold = await bootPlane(life, root, {})
  const coldDescriptor = descriptorOf(cold.ctx)
  assert.equal((coldDescriptor?.user as { legacySettingsMigrationVersion?: number } | undefined)?.legacySettingsMigrationVersion, 2,
    'a cold Loader/Settings composition rereads the created marker as current')
  await cold.dispose()
})

test('a same-id Loader row with a non-canonical package identity is refused before any mutation', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-wrong-identity-')
  const plane = await bootPlane(life, root, { rowName: '@xmoon76/dsh-pi-tui' })
  const before = readFileSync(plane.patchPath, 'utf8')
  await assert.rejects(
    () => migrateProfileTuiPreferences({
      patchPath: plane.patchPath,
      configEditor: (plane.ctx as unknown as { configEditor: ProfileConfigEditorLike }).configEditor,
      forms: settingsOf(plane.ctx),
      home: root,
      resolvePreset: async () => {},
      diag: { warn: () => {}, info: () => {} },
    }),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_SOURCE'
      && /canonical preference authority/u.test(error.message),
  )
  assert.equal(readFileSync(plane.patchPath, 'utf8'), before,
    'a wrong-package row must never receive the canonical migration write')
})

test('the official settings importer and the Host migration interleave without losing or overwriting the legacy values', { timeout: 20_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-importer-race-')
  // The retired document is present BEFORE the real SettingsForms service is
  // constructed. It carries a section the OFFICIAL importer can actually
  // commit (`ui-settings-general` has a mounted entry) plus the TUI section the
  // Host migration owns, so this test interleaves two real profile writes.
  writeFileSync(join(root, 'settings.yaml'), [
    'dsh-pi-tui:',
    '  theme: dark',
    '  responseStyle: concise',
    'ui-settings-general:',
    '  welcomeNoticeVersion: legacy-ack',
    '',
  ].join('\n'))
  let importerAtEditorResolve!: () => void
  const importerAtEditor = new Promise<void>(resolve => { importerAtEditorResolve = resolve })
  let allowImporter!: () => void
  const canonicalAtEditor = new Promise<void>(resolve => { allowImporter = resolve })
  let importerSettledResolve!: () => void
  const importerSettled = new Promise<void>(resolve => { importerSettledResolve = resolve })
  let canonicalEditControlReached = false
  const plane = await bootPlane(life, root, {
    resetUserDocument: true,
    importableSettings: true,
    beforeSettingsStart: ctx => {
      const configEditor = (ctx as unknown as { configEditor: ProfileConfigEditorLike }).configEditor
      const officialEdit = configEditor.edit.bind(configEditor)
      // Hold the OFFICIAL importer's edit until the migration reaches its
      // canonical write. This proves the interleave, not just the final file.
      configEditor.edit = async (entry, change) => {
        if (entry.options.id === 'ui-settings-general') {
          importerAtEditorResolve()
          await canonicalAtEditor
          try {
            return await officialEdit(entry, change)
          } finally {
            importerSettledResolve()
          }
        }
        if (entry.options.id === ROW_ID) {
          canonicalEditControlReached = true
          allowImporter()
          await importerSettled
          assert.equal(
            (descriptorByNs(ctx, 'ui-settings-general')?.user as { welcomeNoticeVersion?: string } | undefined)?.welcomeNoticeVersion,
            'legacy-ack', 'the official importer must commit before the canonical edit enters the profile lock',
          )
        }
        return officialEdit(entry, change)
      }
    },
  })
  // The test lifecycle runs deferred disposers in reverse order. Release
  // the importer before disposing its Host, including after a test failure.
  life.defer(() => allowImporter())
  await importerAtEditor
  assert.equal(
    (descriptorByNs(plane.ctx, 'ui-settings-general')?.user as { welcomeNoticeVersion?: string } | undefined)?.welcomeNoticeVersion,
    undefined, 'the official importer has reached ConfigEditor but is still held before its write',
  )
  const report = await migrateProfileTuiPreferences({
    patchPath: plane.patchPath,
    configEditor: (plane.ctx as unknown as { configEditor: ProfileConfigEditorLike }).configEditor,
    forms: settingsOf(plane.ctx),
    home: root,
    resolvePreset: async () => {},
    diag: { warn: () => {}, info: () => {} },
  })
  assert.equal(report.status, 'migrated')
  assert.equal(canonicalEditControlReached, true,
    'the canonical ConfigEditor.edit control point must actually run')
  assert.equal(existsSync(join(root, 'settings.yaml')), false,
    'the official importer renames the retired document before its first write')
  const imported = readFileSync(join(root, 'settings.yaml.imported'), 'utf8')
  assert.match(imported, /theme: dark/u, 'the imported backup retains the original opinion')
  const importedGeneral = descriptorByNs(plane.ctx, 'ui-settings-general')
  assert.equal((importedGeneral?.user as { welcomeNoticeVersion?: string } | undefined)?.welcomeNoticeVersion,
    'legacy-ack', 'the official importer committed its section exactly once')
  const canonical = descriptorOf(plane.ctx)
  assert.deepEqual(canonical?.user, {
    theme: 'dark', responseStyle: 'concise', legacySettingsMigrationVersion: 2,
  }, 'the canonical values survived the importer interleave exactly once')
  const document = parseYaml(readFileSync(plane.patchPath, 'utf8')) as Array<Record<string, unknown>>
  assert.equal(document.some(row => row.id === 'dsh-pi-tui'), false,
    'the importer must not create a second legacy preference entry')
})

test('a conflicting legacy Direct/Split pair fails closed and never writes the canonical row', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-conflict-')
  const plane = await bootPlane(life, root, {
    resetUserDocument: true,
    userRows: [
      { id: 'tui-app', name: '@xmoon76/dsh-pi-tui', config: { theme: 'dark', footer: 'custom' } },
      { id: 'split-host-pi-tui-runtime', name: '@xmoon76/dsh-pi-tui/host-runtime', config: { theme: 'light', footer: 'custom' } },
    ],
  })
  const bytes = readFileSync(plane.patchPath)
  await assert.rejects(
    () => migrateProfileTuiPreferences({
      patchPath: plane.patchPath,
      configEditor: (plane.ctx as unknown as { configEditor: ProfileConfigEditorLike }).configEditor,
      forms: settingsOf(plane.ctx),
      home: root,
      resolvePreset: async () => {},
      diag: { warn: () => {}, info: () => {} },
    }),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_CONFLICT'
      && error.fields.length === 1 && error.fields[0] === 'theme',
  )
  assert.ok(readFileSync(plane.patchPath).equals(bytes),
    'the fail-closed conflict leaves both raw legacy sources untouched and writes no marker')
})

test('an unsafe !!js scalar in a legacy profile source is rejected, never evaluated', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('prefs-js-')
  const ctx = new Context()
  await ctx.plugin(Loader)
  const plane = await mountPreferencesSettingsPlane(ctx, root, { resetUserDocument: true })
  life.defer(() => ctx.fiber.dispose())
  writeFileSync(plane.patchPath, [
    `- id: ${ROW_ID}`,
    "  name: '@xmoon76/dsh-pi-tui/preferences'",
    '- id: tui-app',
    "  name: '@xmoon76/dsh-pi-tui'",
    '  config:',
    '    theme: !!js env.THEME',
    '',
  ].join('\n'))
  await assert.rejects(
    () => migrateProfileTuiPreferences({
      patchPath: plane.patchPath,
      configEditor: (ctx as unknown as { configEditor: ProfileConfigEditorLike }).configEditor,
      forms: settingsOf(ctx),
      home: root,
      resolvePreset: async () => {},
      diag: { warn: () => {}, info: () => {} },
    }),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_SOURCE'
      && /carries a !!js expression/u.test(error.message),
  )
  assert.match(readFileSync(plane.patchPath, 'utf8'), /!!js env\.THEME/u,
    'the raw source is never rewritten')
})

test('the production bundle declares the canonical row exactly once', () => {
  const bundle = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const entries = parseYaml(bundle) as Array<{ insert?: Array<{ id?: string }>; id?: string }>
  const rows = entries.flatMap(entry => entry.insert ?? [entry])
  assert.equal(rows.filter(row => row.id === ROW_ID).length, 1,
    'the canonical row is declared exactly once in the bundle patch')
  assert.match(bundle, /id: pi-tui-preferences\n      name: '@xmoon76\/dsh-pi-tui\/preferences'\n      disabled: !!js/u,
    'the row is config-only and disabled solely in the daemon supervisor')
})
