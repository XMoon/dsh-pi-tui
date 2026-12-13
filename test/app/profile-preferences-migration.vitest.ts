/**
 * M6 PR-A — the Host-owned canonical TUI preference migration contract.
 *
 * The migration carries the retired Direct (`tui-app`) / Split Host
 * (`split-host-pi-tui-runtime`) profile USER fields and the historical
 * `settings.yaml(.imported)` document into the canonical
 * `pi-tui-preferences` row, once, without trusting the merged effective layer
 * and without ever merging a user-owned whole value. Conflicts, unreadable
 * sources, `!!js` expressions and refused writes fail closed with FIELD NAMES
 * and never advance the marker.
 *
 * @module @xmoon76/dsh-pi-tui/profile-preferences-migration.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stringify as yamlStringify } from 'yaml'
import {
  migrateProfileTuiPreferences,
  TuiPreferencesMigrationError,
  type ProfileConfigEditorLike,
  type ProfilePreferencesMigrationInput,
} from '../../src/app/config/profile-preferences-migration.ts'
import type { MigrationDiagLike } from '../../src/app/config/legacy-settings-migration.ts'
import type { SettingsFormsLike, TuiSettingsDescriptorLike, TuiSettingsPathOp } from '../../src/runtime/direct/tui-settings-direct.ts'

import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const CANONICAL = 'pi-tui-preferences'
const DIRECT = 'tui-app'
const SPLIT = 'split-host-pi-tui-runtime'

interface HarnessState {
  canonical: Record<string, unknown>
  direct?: Record<string, unknown>
  split?: Record<string, unknown>
  registry: Record<string, unknown>
}

function rawPatch(state: HarnessState): string {
  const rows: unknown[] = [
    { id: 'pi-tui-preferences', name: '@xmoon76/dsh-pi-tui/preferences', ...(Object.keys(state.canonical).length ? { config: state.canonical } : {}) },
  ]
  if (state.direct !== undefined) rows.push({ id: DIRECT, name: '@xmoon76/dsh-pi-tui', config: state.direct })
  if (state.split !== undefined) rows.push({ id: SPLIT, name: '@xmoon76/dsh-pi-tui/host-runtime', config: state.split })
  if (Object.keys(state.registry).length > 0) rows.push({ id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: state.registry })
  return yamlStringify(rows)
}

function diagHarness(): { diag: MigrationDiagLike; warnings: Array<{ message: string; fields?: Record<string, unknown> }> } {
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
  return {
    warnings,
    diag: {
      warn: (message, fields) => { warnings.push({ message, fields }) },
      info: () => {},
    },
  }
}

/** A profile-file-backed harness: `forms.describe` and `editor.edit` both
 * observe the SAME raw USER document, so a write is visible to a retry. */
function harness(life: TestLifecycle, options: {
  readonly canonical?: Record<string, unknown>
  readonly direct?: Record<string, unknown>
  readonly split?: Record<string, unknown>
  readonly registry?: Record<string, unknown>
  readonly refuseWrite?: boolean
  readonly beforeChange?: (state: HarnessState, patchPath: string) => void
} = {}) {
  const home = life.tempDir('prefs-migration-')
  const state: HarnessState = {
    canonical: { ...(options.canonical ?? {}) },
    ...(options.direct === undefined ? {} : { direct: { ...options.direct } }),
    ...(options.split === undefined ? {} : { split: { ...options.split } }),
    registry: { ...(options.registry ?? {}) },
  }
  const patchPath = join(home, 'cordis.patch.yml')
  writeFileSync(patchPath, rawPatch(state), 'utf8')
  let revision = 3
  const writes: Array<Record<string, unknown>> = []
  const mutations: Array<{ ns: string; ops: readonly TuiSettingsPathOp[]; revision?: number }> = []
  const forms: SettingsFormsLike = {
    describe: (): readonly TuiSettingsDescriptorLike[] => [
      { ns: CANONICAL, value: { ...state.canonical }, user: { ...state.canonical }, revision },
      { ns: 'agent-preset-registry', value: { ...state.registry }, user: { ...state.registry }, revision: 9 },
    ],
    mutate: async (ns, ops, expectedRevision) => {
      if (expectedRevision !== undefined && expectedRevision !== revision && ns === CANONICAL) {
        throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
      }
      mutations.push({ ns, ops, revision: expectedRevision })
      const section = ns === 'agent-preset-registry' ? state.registry : state.canonical
      for (const op of ops) {
        if (op.op === 'set') section[op.path[0]!] = op.value
        else delete section[op.path[0]!]
      }
      revision += 1
    },
  }
  const configEditor: ProfileConfigEditorLike = {
    entries: () => [{ options: { id: CANONICAL, name: '@xmoon76/dsh-pi-tui/preferences' } }],
    edit: async (_entry, change) => {
      if (options.refuseWrite === true) {
        throw new Error(`Configuration for "${CANONICAL}" is overridden by a home patch or command-line overlay`)
      }
      options.beforeChange?.(state, patchPath)
      const next = change({}, {})
      writes.push(next)
      state.canonical = next
      revision += 1
      writeFileSync(patchPath, rawPatch(state), 'utf8')
    },
  }
  const diagnostics = diagHarness()
  const input = (resolvePreset: (id: string) => Promise<void> = async () => {}): ProfilePreferencesMigrationInput => ({
    patchPath,
    configEditor,
    forms,
    home,
    resolvePreset,
    diag: diagnostics.diag,
  })
  return { home, state, patchPath, writes, mutations, input, warnings: diagnostics.warnings, document: () => readFileSync(patchPath, 'utf8') }
}

const alwaysResolves: (id: string) => Promise<void> = async () => {}
const neverResolves: (id: string) => Promise<void> = async (id) => {
  throw Object.assign(new Error(`Unknown agent preset: ${id}`), { code: 'agent-preset/not-found' })
}

function legacyDocument() {
  return `dsh-pi-tui:
  theme: dark
  iconStyle: symbols
  footer: custom
  displayPreset: compact
  notificationMode: always
  wheelScrollLines: "5"
  progressUpdates: frequent
  responseStyle: concise
  history:
    /workspace: [legacy-only-command]
agent-presets:
  default: minimal
`
}

function withLegacy(h: ReturnType<typeof harness>, document = legacyDocument()) {
  writeFileSync(join(h.home, 'settings.yaml'), document, 'utf8')
  return h
}

test('a legacy document alone migrates into the canonical row and completes marker 2', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = withLegacy(harness(life))
  const report = await migrateProfileTuiPreferences(h.input(alwaysResolves))
  assert.equal(report.status, 'migrated')
  assert.equal(h.writes.length, 1)
  assert.equal(h.writes[0]!.theme, 'dark')
  assert.equal(h.writes[0]!.displayPreset, 'compact')
  assert.equal(h.writes[0]!.legacySettingsMigrationVersion, 2)
  assert.equal('history' in h.writes[0]!, false, 'legacy input history is not a Config preference')
  assert.match(readFileSync(join(h.home, 'settings.yaml'), 'utf8'), /legacy-only-command/u)
  assert.deepEqual(h.mutations.filter(call => call.ns === 'agent-preset-registry').map(call => call.ops), [
    [{ op: 'set', path: ['selectedDefault'], value: 'minimal' }],
  ])
  const before = h.document()
  assert.equal((await migrateProfileTuiPreferences(h.input(alwaysResolves))).status, 'current')
  assert.equal(h.writes.length, 1)
  assert.equal(h.mutations.length, 1)
  assert.equal(h.document(), before)
})

test('legacy display opinions keep their historical mapping without pinning an absent preference', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  for (const [fields, expected] of [
    ['  theme: dark\n', undefined],
    ['  focusMode: "off"\n', 'full'],
    ['  focusMode: false\n', 'full'],
    ['  displayPreset: invalid\n', 'full'],
    ['  displayPreset: null\n', 'full'],
    ['  displayPreset: full\n', 'full'],
  ] as const) {
    const h = withLegacy(harness(life), `dsh-pi-tui:\n${fields}`)
    await migrateProfileTuiPreferences(h.input())
    assert.equal(h.writes[0]!.displayPreset, expected)
  }
})

test('a legacy Split profile USER value migrates without needing the row ACTIVE', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { split: { theme: 'light' } })
  const report = await migrateProfileTuiPreferences(h.input())
  assert.equal(report.status, 'migrated')
  assert.deepEqual(h.writes, [{ theme: 'light', legacySettingsMigrationVersion: 2 }])
})

test('two RAW-equal legacy USER sources migrate once', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { direct: { theme: 'dark' }, split: { theme: 'dark' } })
  const report = await migrateProfileTuiPreferences(h.input())
  assert.equal(report.status, 'migrated')
  assert.equal(h.writes[0]!.theme, 'dark')
})


test('whole-value fields conflict as whole values and are never deep-merged', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, {
    direct: { footerCommand: { schemaVersion: 1, command: 'date', timeoutMs: 1, refreshIntervalMs: 1, maxRows: 1 } },
    split: { footerCommand: { schemaVersion: 1, command: 'uptime', timeoutMs: 1, refreshIntervalMs: 1, maxRows: 1 } },
  })
  await assert.rejects(
    () => migrateProfileTuiPreferences(h.input()),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_CONFLICT'
      && error.fields.includes('footerCommand'),
  )
  assert.equal(h.writes.length, 0)
})

test('an explicit canonical USER field wins; the remaining fields still migrate', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, {
    canonical: { theme: 'light' },
    direct: { theme: 'dark', responseStyle: 'concise' },
    split: { theme: 'auto' },
  })
  const report = await migrateProfileTuiPreferences(h.input())
  assert.equal(report.status, 'migrated')
  assert.equal(h.writes[0]!.theme, 'light', 'canonical theme wins')
  assert.equal(h.writes[0]!.responseStyle, 'concise', 'an unowned field still migrates')
})

test('a concurrent migration that completed under the lock is current, not a write', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, {
    beforeChange: (state, patchPath) => {
      state.canonical = { legacySettingsMigrationVersion: 2 }
      writeFileSync(patchPath, rawPatch(state), 'utf8')
    },
  })
  const report = await migrateProfileTuiPreferences(h.input())
  assert.equal(report.status, 'current')
  assert.equal(h.writes.length, 0)
})

test('an invalid profile USER value fails closed without advancing the marker', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { direct: { theme: 42 } })
  const before = h.document()
  await assert.rejects(
    () => migrateProfileTuiPreferences(h.input()),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_SOURCE'
      && error.fields.includes('theme'),
  )
  assert.equal(h.writes.length, 0)
  assert.equal(h.document(), before)
})

test('a malformed historical field is skipped with a diagnostic while the rest migrates', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life)
  writeFileSync(join(h.home, 'settings.yaml'), `dsh-pi-tui:
  theme: dark
  footerLayout: { not: a layout }
`, 'utf8')
  const report = await migrateProfileTuiPreferences(h.input())
  assert.equal(report.status, 'migrated')
  assert.equal(h.writes[0]!.theme, 'dark')
  assert.equal(h.writes[0]!.footerLayout, undefined)
  assert.ok(h.warnings.some(w => JSON.stringify(w).includes('footerLayout')), 'the ignored field is identified')
})

test('the legacy focusMode only converges into displayPreset', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life)
  writeFileSync(join(h.home, 'settings.yaml'), 'dsh-pi-tui:\n  focusMode: "on"\n', 'utf8')
  await migrateProfileTuiPreferences(h.input())
  assert.equal(h.writes[0]!.displayPreset, 'focus')
})

test('an invalid legacy preset default is a diagnostic; the official default stays', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = withLegacy(harness(life))
  const report = await migrateProfileTuiPreferences(h.input(neverResolves))
  assert.equal(report.status, 'migrated')
  assert.equal(report.presetDefault, undefined)
  assert.ok(h.warnings.some(w => /preset default is invalid or unavailable/u.test(w.message)))
  assert.equal(h.mutations.some(call => call.ns === 'agent-preset-registry'), false)
})

test('a registry selectedDefault the USER already owns is never rewritten', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = withLegacy(harness(life, { registry: { selectedDefault: 'standard' } }))
  await migrateProfileTuiPreferences(h.input(alwaysResolves))
  assert.equal(h.mutations.some(call => call.ns === 'agent-preset-registry'), false)
})


test('a missing Settings surface fails closed while legacy USER values survive', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { direct: { theme: 'dark' } })
  const before = h.document()
  await assert.rejects(
    () => migrateProfileTuiPreferences({ ...h.input(), forms: undefined }),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_UNAVAILABLE'
      && /refusing to start with defaults/u.test(error.message),
    'a legacy value must not be silently replaced by canonical defaults',
  )
  assert.equal(h.document(), before, 'the raw legacy source is preserved')
  assert.equal(h.writes.length, 0, 'no canonical write happened')
})

test('a completed canonical marker makes preserved legacy rows diagnosis-only, not a startup failure', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { canonical: { theme: 'dark', legacySettingsMigrationVersion: 2 }, direct: { theme: 'dark' } })
  const report = await migrateProfileTuiPreferences({ ...h.input(), forms: undefined })
  assert.deepEqual(report, { status: 'unavailable', reason: 'settings service unavailable' })
  assert.equal(h.writes.length, 0)
})

test('a retired row holding only sessionId / an old marker is not an outstanding preference migration', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { direct: { sessionId: 's-1', legacySettingsMigrationVersion: 1 } })
  const report = await migrateProfileTuiPreferences({ ...h.input(), forms: undefined })
  assert.deepEqual(report, { status: 'unavailable', reason: 'settings service unavailable' })
  assert.equal(h.writes.length, 0)
})

test('a legacy preset default alone is an outstanding migration when the registry USER does not own it', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life)
  writeFileSync(join(h.home, 'settings.yaml'), ['agent-presets:', '  default: minimal', ''].join('\n'))
  await assert.rejects(
    () => migrateProfileTuiPreferences({ ...h.input(), forms: undefined }),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_UNAVAILABLE',
    'the preset destination must not be silently skipped without a write surface',
  )
  assert.equal(h.writes.length, 0)
})

test('a legacy preset default already owned by the registry USER is not outstanding', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { registry: { selectedDefault: 'standard' } })
  writeFileSync(join(h.home, 'settings.yaml'), ['agent-presets:', '  default: minimal', ''].join('\n'))
  const report = await migrateProfileTuiPreferences({ ...h.input(), forms: undefined })
  assert.deepEqual(report, { status: 'unavailable', reason: 'settings service unavailable' })
  assert.equal(h.writes.length, 0)
})

test('a missing Settings surface with no surviving legacy value is a safe unavailable no-op', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life)
  const report = await migrateProfileTuiPreferences({ ...h.input(), forms: undefined })
  assert.deepEqual(report, { status: 'unavailable', reason: 'settings service unavailable' })
  assert.equal(h.writes.length, 0)
})

test('a missing canonical Loader entry fails closed while legacy USER values survive', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { direct: { theme: 'dark' } })
  const before = h.document()
  const configEditor = {
    entries: () => [],
    edit: async () => { throw new Error('the canonical edit must never run') },
  } as unknown as ProfileConfigEditorLike
  await assert.rejects(
    () => migrateProfileTuiPreferences({ ...h.input(), configEditor }),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_UNAVAILABLE',
  )
  assert.equal(h.document(), before)
  assert.equal(h.writes.length, 0)
})

test('a refused canonical write is a WRITE failure and does not advance the marker', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life, { direct: { theme: 'dark' }, refuseWrite: true })
  const before = h.document()
  await assert.rejects(
    () => migrateProfileTuiPreferences(h.input()),
    (error: unknown) => error instanceof TuiPreferencesMigrationError
      && error.code === 'TUI_PREFERENCES_MIGRATION_WRITE'
      && /overridden by a home patch or command-line overlay/u.test(error.message),
  )
  assert.equal(h.writes.length, 0)
  assert.equal(h.document(), before)
})


test('the historical .imported document is read when the live file is gone', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const h = harness(life)
  writeFileSync(join(h.home, 'settings.yaml.imported'), 'dsh-pi-tui:\n  theme: light\n', 'utf8')
  await migrateProfileTuiPreferences(h.input())
  assert.equal(h.writes[0]!.theme, 'light')
})
