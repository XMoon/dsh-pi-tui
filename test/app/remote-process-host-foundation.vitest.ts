/**
 * M4-B2-HF Host-only composition contract test.
 *
 * Reads the REAL Host-only overlay the Host entry writes and drives the REAL
 * readiness audit over a Loader-shaped fixture (rows + fiber states + reflect
 * services). It does not boot a DSH Profile: the real cross-process Profile is
 * the split-process smoke's job; this suite pins the exact row inventory and
 * the fail-closed audit conditions.
 *
 * @module @xmoon76/dsh-pi-tui/remote-process-host-foundation.test
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { symbols, type Context } from '@deepseek-ai/cordis'
import { HOST_ONLY_PATCH, hostOnlyPatchForNetwork } from '../../src/app/remote-process/local-host-entry.ts'
import {
  assertHostOnlyComposition,
  assertHostRuntimeColdAdmission,
  collectHostEntryStatus,
  verifyRootRuntimeOwner,
  type RootRuntimeOwnerFacts,
} from '../../src/app/remote-process/host-bootstrap.ts'
import { REMOTE_HOST_PREREQUISITE_SERVICES } from '../../src/app/remote/host-prerequisites.ts'
import { PI_TUI_HOST_READY_SERVICE } from '../../src/app/host/host-runtime-ready.ts'
import { PI_TUI_CREDENTIAL_RECORDS_NAMESPACE } from '../../src/runtime/remote/pi-tui-credential-records-contract.ts'
import { PI_TUI_WEB_ACCESS_ROWS } from '../../src/app/host/features/web-roster.ts'
import { PI_TUI_SESSION_POLICY_NAMESPACE } from '../../src/runtime/remote/pi-tui-session-policy-contract.ts'
import { PI_TUI_DEFAULT_MODEL_NAMESPACE } from '../../src/runtime/remote/pi-tui-default-model-contract.ts'
import { PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE } from '../../src/runtime/remote/pi-tui-native-contributions-contract.ts'
import { PI_TUI_SCOPED_CONTRIBUTIONS_OWNER } from '../../src/app/remote-process/local-scoped-contributions.ts'

/** One row of a real patch file (in-place override or `insert` entry). */
interface OverlayRow {
  readonly id: string
  readonly name?: string
  readonly inject?: readonly string[]
  readonly disabled?: boolean
  readonly config?: Record<string, unknown>
}

/** One top-level overlay entry: an in-place row override or an `insert` group. */
interface OverlayEntry extends OverlayRow {
  readonly insert?: readonly OverlayRow[]
}

const OVERLAY_ENTRIES = parseYaml(HOST_ONLY_PATCH, {
  // The official include dialect has one `!!js` scalar (office-kit's Host data
  // output path). Keep it as its verbatim expression text for the contract
  // assertions instead of letting an unknown tag warn.
  customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
}) as OverlayEntry[]
const OVERLAY_ROWS = OVERLAY_ENTRIES.flatMap(entry => entry.insert ?? [entry])

function overlayRowsOf(text: string): OverlayEntry[] {
  return (parseYaml(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  }) as OverlayEntry[]).flatMap(entry => entry.insert ?? [entry])
}

test('hostOnlyPatchForNetwork injects the two axes without changing the static baseline', () => {
  assert.doesNotMatch(HOST_ONLY_PATCH, /publicUrl:/u, 'the static baseline keeps no network override')
  const defaultPatch = hostOnlyPatchForNetwork({
    listen: { kind: 'policy', bindHost: '127.0.0.1', port: 3081 },
    publicUrl: '',
    trustedHosts: [],
  })
  const defaultRows = overlayRowsOf(defaultPatch)
  assert.deepEqual(defaultRows.find(row => row.id === 'webserver')?.config, { host: '127.0.0.1', port: 3081 })
  assert.deepEqual(defaultRows.find(row => row.id === 'split-host-connection')?.config, { trustedHosts: [] })
  const defaultWebRuntime = defaultRows.find(row => row.id === 'web-runtime')
  assert.equal(defaultWebRuntime?.config?.publicUrl, undefined)
  assert.equal(defaultWebRuntime?.config?.openBrowser, false)

  const lanPatch = hostOnlyPatchForNetwork({
    listen: { kind: 'policy', bindHost: '::1', port: 3081 },
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['proxy.example', '127.0.0.1:3081'],
  })
  const lanRows = overlayRowsOf(lanPatch)
  assert.deepEqual(lanRows.find(row => row.id === 'webserver')?.config, { host: '::1', port: 3081 })
  assert.deepEqual(lanRows.find(row => row.id === 'split-host-connection')?.config, {
    trustedHosts: ['proxy.example', '127.0.0.1:3081'],
  })
  const lanWebRuntime = lanRows.find(row => row.id === 'web-runtime')
  assert.equal(lanWebRuntime?.config?.publicUrl, 'https://proxy.example/ui/')
  assert.equal(lanWebRuntime?.config?.openBrowser, false, 'the other fixed Web values survive the publicUrl merge')

  const dollarPublicUrl = "https://proxy.example/a$&b/$$/c$`d/$'e/"
  const dollarRows = overlayRowsOf(hostOnlyPatchForNetwork({
    listen: { kind: 'overridden' },
    publicUrl: dollarPublicUrl,
    trustedHosts: [],
  }))
  assert.equal(dollarRows.find(row => row.id === 'web-runtime')?.config?.publicUrl, dollarPublicUrl,
    'a publicUrl with $ replacement patterns is emitted literally, never expanded by String.replace')

  const overriddenPatch = hostOnlyPatchForNetwork({
    listen: { kind: 'overridden' },
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['proxy.example'],
  })
  const overriddenRows = overlayRowsOf(overriddenPatch)
  assert.equal(overriddenRows.find(row => row.id === 'webserver')?.config, undefined,
    'an advanced webserver override is never rewritten')
  assert.deepEqual(overriddenRows.find(row => row.id === 'split-host-connection')?.config, {
    trustedHosts: ['proxy.example'],
  })
  assert.equal(overriddenRows.find(row => row.id === 'web-runtime')?.config?.publicUrl,
    'https://proxy.example/ui/')
})

/** The bundle's OWN patch, read from the tracked file the profile installs. */
const BUNDLE_ENTRIES = parseYaml(
  readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8'),
  { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] },
) as OverlayEntry[]
const BUNDLE_ROWS = BUNDLE_ENTRIES.flatMap(entry => entry.insert ?? [entry])

const WORKSPACE_CONTROLLER_PACKAGE = '@deepseek-ai/dsh-api-workspace-controller'
const ACCOUNT_PACKAGE = '@deepseek-ai/dsh-deepseek-account'
const WORKSPACE_REGISTRY_PACKAGE = '@deepseek-ai/dsh-workspace'
const DIRECTORY_PICKER_PACKAGE = '@deepseek-ai/dsh-host-directory-picker-browse'
const DELIVERABLE_GUIDANCE_ID = 'deliverable-file-references'
const DELIVERABLE_GUIDANCE_PACKAGE = '@deepseek-ai/dsh-deliverable-file-references'
const OFFICE_PACKAGE = '@deepseek-ai/dsh-office-kit'
const HARNESS_DEV_CONTEXT_PACKAGE = '@deepseek-ai/dsh-harness-dev-context'

/**
 * The shared deliverable guidance is a base-profile Host row. Direct and Split
 * inherit it; the Web overlay owns neither a copy nor the Web-only Office row.
 */
function assertSharedDeliverableGuidance(
  bundleEntries: readonly OverlayEntry[],
  overlayEntries: readonly OverlayEntry[],
): void {
  const bundle = bundleEntries.flatMap(entry => entry.insert ?? [entry])
  const overlay = overlayEntries.flatMap(entry => entry.insert ?? [entry])
  const guidance = bundle.filter(candidate => candidate.id === DELIVERABLE_GUIDANCE_ID)
  assert.equal(guidance.length, 1, 'the base profile must own exactly one deliverable guidance row')
  assert.equal(guidance[0].name, DELIVERABLE_GUIDANCE_PACKAGE,
    'the shared guidance row must load the official package')
  assert.notEqual(guidance[0].disabled, true,
    'the shared guidance row must remain enabled for Direct and Split Host')
  const fileReferenceIndex = bundle.findIndex(candidate => candidate.id === 'file-reference-local')
  const guidanceIndex = bundle.findIndex(candidate => candidate.id === DELIVERABLE_GUIDANCE_ID)
  const presetRegistryIndex = bundle.findIndex(candidate => candidate.id === 'agent-preset-registry')
  assert.equal(guidanceIndex, fileReferenceIndex + 1,
    'the shared guidance row must immediately follow file-reference-local')
  assert.ok(guidanceIndex < presetRegistryIndex,
    'the shared guidance row must precede the agent preset registry')
  assert.equal(bundle.filter(candidate => candidate.name === DELIVERABLE_GUIDANCE_PACKAGE).length, 1,
    'the official shared guidance package must have exactly one base-profile owner')
  assert.equal(overlay.some(candidate => candidate.id === DELIVERABLE_GUIDANCE_ID
    || candidate.name === DELIVERABLE_GUIDANCE_PACKAGE), false,
  'the Host-only overlay must inherit shared guidance without declaring a second row')
  assert.equal(bundle.some(candidate => candidate.name === OFFICE_PACKAGE), false,
    'the Web-only Office package must not enter the common Direct profile')
  assert.equal(bundle.some(candidate => candidate.name === HARNESS_DEV_CONTEXT_PACKAGE), false,
    'the DSH GUI development context must stay out of the common profile')
  assert.equal(overlay.some(candidate => candidate.name === HARNESS_DEV_CONTEXT_PACKAGE), false,
    'the DSH GUI development context must stay out of the Split Host overlay')
}

function row(id: string): OverlayRow {
  const matches = OVERLAY_ROWS.filter(candidate => candidate.id === id)
  assert.equal(matches.length, 1, `the overlay must own exactly one "${id}" row`)
  return matches[0]
}

/**
 * The Workspace Remote composition contract, shared by the positive assertion
 * and its negative controls so each control proves THIS assertion group rejects
 * the mutation instead of a private copy.
 */
function assertWorkspaceComposition(
  bundleEntries: readonly OverlayEntry[],
  overlayEntries: readonly OverlayEntry[],
): void {
  const bundle = bundleEntries.flatMap(entry => entry.insert ?? [entry])
  const overlay = overlayEntries.flatMap(entry => entry.insert ?? [entry])
  const registries = bundle.filter(candidate => candidate.id === 'workspace')
  assert.equal(registries.length, 1, 'the bundle must own exactly one official "workspace" registry row')
  assert.equal(registries[0].name, WORKSPACE_REGISTRY_PACKAGE)
  const controllers = bundle.filter(candidate => candidate.id === 'workspace-controller')
  assert.equal(controllers.length, 1, 'the bundle must own exactly one stable "workspace-controller" row')
  assert.equal(controllers[0].name, WORKSPACE_CONTROLLER_PACKAGE,
    'the Workspace Controller row must load the official package')
  assert.deepEqual(controllers[0].inject, ['tuiStartup'],
    'Direct must gate the Workspace Controller on the same command-line admission as the TUI')
  // A second owner under a `split-host-` prefix would register the same
  // `workspace` namespace from a different row id.
  for (const rows of [bundle, overlay]) {
    assert.equal(rows.some(candidate => candidate.id === 'split-host-workspace-controller'), false,
      'no overlay may introduce a parallel split-host Workspace Controller owner')
  }
  // The Host-only overlay retunes the bundle's OWN row in place: exactly one
  // top-level override of that id, with the startup gate removed and nothing
  // re-declared (a `name` here would insert a second Loader row).
  const overrides = overlayEntries.filter(entry => entry.insert === undefined && entry.id === 'workspace-controller')
  assert.equal(overrides.length, 1, 'the Host-only overlay must override exactly one "workspace-controller" row in place')
  assert.deepEqual(overrides[0].inject, [],
    'the Host-only override must remove only the tuiStartup dependency')
  assert.equal(overrides[0].name, undefined, 'the in-place override must not re-declare the package')
  assert.equal(overrides[0].disabled, undefined, 'the Host-only overlay must not disable the Workspace Controller')
  assert.equal(overrides[0].config, undefined, 'the Host-only overlay must not replace the row config')
  // No inserted row of either official package: the registry stays the
  // bundle's own row and the controller is retuned in place, so a second
  // Loader row can never own either service.
  const inserted = overlayEntries.flatMap(entry => entry.insert ?? [])
  for (const name of [WORKSPACE_CONTROLLER_PACKAGE, WORKSPACE_REGISTRY_PACKAGE]) {
    assert.equal(inserted.filter(candidate => candidate.name === name).length, 0,
      `the Host-only overlay must not INSERT a "${name}" row`)
  }
  assert.equal(overlayEntries.filter(entry => entry.insert === undefined && entry.id === 'workspace').length, 0,
    'the Host-only overlay must not override the official "workspace" registry row')
}

/**
 * The ONE official Host directory-browse backend, shared by the positive
 * assertion and its negative controls so each control proves THIS assertion
 * group rejects the mutation instead of a private copy.
 */
function assertDirectoryBrowseComposition(
  bundleEntries: readonly OverlayEntry[],
  overlayEntries: readonly OverlayEntry[],
): void {
  const bundle = bundleEntries.flatMap(entry => entry.insert ?? [entry])
  const overlay = overlayEntries.flatMap(entry => entry.insert ?? [entry])
  const backends = bundle.filter(candidate => candidate.id === 'directory-picker')
  assert.equal(backends.length, 1, 'the bundle must own exactly one "directory-picker" backend row')
  assert.equal(backends[0].name, DIRECTORY_PICKER_PACKAGE,
    'the browse backend must be the official browse package, never the native/auto chooser')
  assert.deepEqual(backends[0].inject, ['tuiStartup'],
    'Direct must gate the browse backend on the same command-line admission as the TUI')
  // The Host-only overlay retunes the bundle's OWN row in place: exactly one
  // top-level override of that id with only the startup gate removed.
  const overrides = overlayEntries.filter(entry => entry.insert === undefined && entry.id === 'directory-picker')
  assert.equal(overrides.length, 1,
    'the Host-only overlay must override exactly one "directory-picker" row in place')
  assert.deepEqual(overrides[0].inject, [],
    'the Host-only override must remove only the tuiStartup dependency')
  assert.equal(overrides[0].name, undefined, 'the in-place override must not re-declare the package')
  assert.equal(overrides[0].disabled, undefined, 'the Host-only overlay must not disable the browse backend')
  assert.equal(overrides[0].config, undefined, 'the Host-only overlay must not replace the row config')
  // No inserted row of the official browse package: a second Loader row would
  // register `ctx.directoryPicker` twice.
  const inserted = overlayEntries.flatMap(entry => entry.insert ?? [])
  assert.equal(inserted.filter(candidate => candidate.name === DIRECTORY_PICKER_PACKAGE).length, 0,
    `the Host-only overlay must not INSERT a "${DIRECTORY_PICKER_PACKAGE}" row`)
  // The controller is still the Workspace Controller's child, never a row.
  for (const rows of [bundle, overlay]) {
    assert.equal(rows.some(candidate => candidate.id === 'directory-picker-controller'
      || candidate.name === '@deepseek-ai/dsh-api-workspace-controller/directory-picker'), false,
    'the DirectoryPickerController must stay the Workspace Controller child plugin')
  }
}

/** The thirteen Host execution rows whose lifetime must not depend on the
 *  mutable `tuiStartup` provider: `webserver` / `workspace-files` /
 *  `workspace-controller` / `directory-picker` / `split-host-session-stats` are
 *  the five existing bundle rows overridden in place, the other eight are the
 *  Host-only inserted rows. The rc.2 official `deepseek-account` owner is a
 *  BASE row (not an overlay row): the overlay must not mount a second account
 *  controller. */
const HOST_EXECUTION_INJECT: ReadonlyArray<{ id: string; inject: readonly string[] }> = [
  { id: 'split-host-connection', inject: ['credentials', 'webServer'] },
  { id: 'split-host-file-upload', inject: ['agents', 'attachments', 'commands', 'connection'] },
  { id: 'split-host-turn-outline', inject: ['sessionProjections'] },
  {
    id: 'split-host-session-controller',
    inject: [
      'agentDefaultModel', 'agents', 'attachments', 'fileUploads', 'fs', 'llm',
      'remoteAccess', 'sessions', 'sessionProjections', 'sessionQuery', 'typert', 'workspaceRegistry',
    ],
  },
  { id: 'split-host-settings-controller', inject: ['typert'] },
  { id: 'split-host-session-log-download', inject: ['commands', 'connection'] },
]

/**
 * Pin the exact dependency set of the Host execution rows. Shared by
 * the positive assertion and its negative control so the control proves THIS
 * assertion group rejects a reintroduced `tuiStartup`, not a private copy.
 */
function assertHostExecutionInject(entries: readonly OverlayEntry[]): void {
  const rows = entries.flatMap(entry => entry.insert ?? [entry])
  const bundleRows = BUNDLE_ENTRIES.flatMap(entry => entry.insert ?? [entry])
  for (const { id, inject } of HOST_EXECUTION_INJECT) {
    const matches = rows.filter(candidate => candidate.id === id)
    assert.equal(matches.length, 1, `the overlay must own exactly one "${id}" row`)
    assert.deepEqual(matches[0].inject, inject, `the "${id}" row inject mismatch`)
    assert.equal(matches[0].inject?.includes('tuiStartup'), false,
      `the "${id}" row must not depend on the mutable tuiStartup provider`)
  }
  const runtimeMatches = bundleRows.filter(candidate => candidate.id === 'split-host-pi-tui-runtime')
  assert.equal(runtimeMatches.length, 1, 'the bundle must own exactly one "split-host-pi-tui-runtime" carrier row')
  assert.equal(runtimeMatches[0].inject, undefined, 'the legacy config carrier must not declare business inject')
  assert.equal(rows.every(candidate => candidate.id !== 'split-host-pi-tui-runtime' || candidate.name === undefined),
    true, 'the overlay must only enable the bundle-declared Host Runtime config carrier row')
  // The existing bundle rows are overridden in place; inserting them again would
  // create a second service owner instead of retuning the production row. The
  // official session-stats row keeps its own bundle declaration and only
  // withdraws the Direct `tuiStartup` admission gate.
  for (const { id, inject } of [
    { id: 'authentication-token', inject: [] },
    { id: 'webserver', inject: [] },
    { id: 'workspace-files', inject: [] },
    { id: 'workspace-controller', inject: [] },
    { id: 'directory-picker', inject: [] },
    { id: 'split-host-session-stats', inject: ['sessionProjections'] },
  ]) {
    const topLevel = entries.filter(entry => entry.insert === undefined && entry.id === id)
    assert.equal(topLevel.length, 1, `the overlay must declare exactly one top-level "${id}" override`)
    assert.deepEqual(topLevel[0].inject, inject, `the "${id}" top-level override inject mismatch`)
    assert.equal(topLevel[0].name, undefined, `the "${id}" in-place override must not re-declare the package`)
  }
}

const FOUNDATION_ROWS: ReadonlyArray<{ owner: string; id: string; name: string }> = [
  { owner: 'fileUpload', id: 'split-host-file-upload', name: '@deepseek-ai/dsh-client-file-upload' },
  { owner: 'sessionStats', id: 'split-host-session-stats', name: '@deepseek-ai/dsh-session-stats' },
  { owner: 'turnOutline', id: 'split-host-turn-outline', name: '@deepseek-ai/dsh-session-turn-outline' },
  { owner: 'sessionController', id: 'split-host-session-controller', name: '@deepseek-ai/dsh-api-session-controller' },
  { owner: 'settingsController', id: 'split-host-settings-controller', name: '@deepseek-ai/dsh-api-settings-controller' },
  { owner: 'sessionLogExport', id: 'split-host-session-log-download', name: '@deepseek-ai/dsh-session-log-export' },
  { owner: 'cordisHostRunner', id: 'cordis-host-runner', name: '@deepseek-ai/dsh-cordis-host-runner' },
  { owner: 'authenticationToken', id: 'authentication-token', name: '@deepseek-ai/dsh-host-authentication-token' },
  { owner: 'piTuiHostRuntimeConfig', id: 'split-host-pi-tui-runtime', name: '@xmoon76/dsh-pi-tui/host-runtime' },
]

test('the shared deliverable guidance is inherited by Direct and Split without Web coupling', () => {
  assertSharedDeliverableGuidance(BUNDLE_ENTRIES, OVERLAY_ENTRIES)
  const guidanceGroup = BUNDLE_ENTRIES.find(entry => entry.insert?.some(row => row.id === DELIVERABLE_GUIDANCE_ID))
  assert.ok(guidanceGroup?.insert !== undefined, 'the base profile must contain the shared guidance in an insert group')
  const mutateBundle = (mutate: (rows: readonly OverlayRow[]) => readonly OverlayRow[]): OverlayEntry[] =>
    BUNDLE_ENTRIES.map(entry => entry === guidanceGroup ? { ...entry, insert: mutate(entry.insert ?? []) } : entry)

  assert.throws(
    () => assertSharedDeliverableGuidance(
      mutateBundle(rows => rows.filter(candidate => candidate.id !== DELIVERABLE_GUIDANCE_ID)),
      OVERLAY_ENTRIES,
    ),
    /exactly one deliverable guidance row/u,
    'a missing shared row must fail the common-profile assertion',
  )
  assert.throws(
    () => assertSharedDeliverableGuidance(
      mutateBundle(rows => rows.map(candidate => candidate.id === DELIVERABLE_GUIDANCE_ID
        ? { ...candidate, name: '@deepseek-ai/dsh-file-reference-local' }
        : candidate)),
      OVERLAY_ENTRIES,
    ),
    /official package/u,
    'a repointed shared row must fail the common-profile assertion',
  )
  assert.throws(
    () => assertSharedDeliverableGuidance(
      mutateBundle(rows => [...rows, { id: DELIVERABLE_GUIDANCE_ID, name: DELIVERABLE_GUIDANCE_PACKAGE }]),
      OVERLAY_ENTRIES,
    ),
    /exactly one deliverable guidance row/u,
    'a duplicated shared row must fail the common-profile assertion',
  )
})

test('the Host-only overlay declares the official Host service rows and only ENABLES the bundle-declared Host Runtime row', () => {
  // B1 rows unchanged.
  assert.equal(row('split-host-connection').name, '@deepseek-ai/dsh-client-connection')
  assert.deepEqual(row('split-host-api-remotes').inject, ['typertGateway', 'connection'])
  // Retired Direct TUI/Client-UI rows are absent from both bundle and overlay.
  for (const id of ['tui-app', 'pi-tui-extension-host', 'pi-tui-builtins']) {
    assert.equal(BUNDLE_ROWS.some(candidate => candidate.id === id), false, `${id} must be absent from bundle`)
    assert.equal(OVERLAY_ROWS.some(candidate => candidate.id === id), false, `${id} must be absent from overlay`)
  }
  // The two B1 rows, seven official service rows and the enable-only runtime row.
  assert.equal(OVERLAY_ROWS.filter(candidate => candidate.id.startsWith('split-host-')).length, 9,
    'the overlay must own the two B1 rows, six official Host service rows and the enable-only runtime row')
  for (const { id, name } of FOUNDATION_ROWS) {
    if (id === 'split-host-pi-tui-runtime' || id === 'split-host-session-stats') continue
    if (id === 'cordis-host-runner' || id === 'authentication-token') {
      assert.deepEqual(BUNDLE_ROWS.filter(candidate => candidate.id === id).map(candidate => candidate.name), [name])
      continue
    }
    assert.equal(row(id).name, name)
  }
  // PR2: the official whole-log stats row is now the BUNDLE's single
  // declaration; the Host-only overlay only retunes its inject and must not
  // re-declare (or duplicate) the package.
  const statsBundle = BUNDLE_ROWS.filter(candidate => candidate.id === 'split-host-session-stats')
  assert.equal(statsBundle.length, 1, 'the bundle must own exactly one official session-stats row')
  assert.equal(statsBundle[0].name, '@deepseek-ai/dsh-session-stats')
  assert.deepEqual(statsBundle[0].inject, ['tuiStartup', 'sessionProjections'],
    'Direct keeps the command-line admission gate; the Host-only overlay withdraws it')
  assert.deepEqual(row('split-host-session-stats').inject, ['sessionProjections'])
  assert.deepEqual(row('split-host-session-stats'), { id: 'split-host-session-stats', inject: ['sessionProjections'] },
    'the Host-only override only retunes the bundle row')
  // The package runtime stays ONE combined row, but the BUNDLE declares it: the
  // official ConfigEditor refuses to persist an entry whose config a home patch
  // or command-line overlay overrides, and this row is the Split Host's ONE live
  // TUI settings authority. The overlay therefore only flips `disabled`.
  const bundleRuntime = BUNDLE_ROWS.filter(candidate => candidate.id === 'split-host-pi-tui-runtime')
  assert.equal(bundleRuntime.length, 1, 'one built-in Host Runtime Loader row, declared by the bundle')
  assert.equal(bundleRuntime[0].name, '@xmoon76/dsh-pi-tui/host-runtime')
  assert.deepEqual(bundleRuntime[0].config, { sessionId: '' }, 'the bundle owns the default config')
  assert.equal(bundleRuntime[0].disabled, true,
    'declared disabled so Direct and the daemon supervisor never mount a second Host runtime')
  assert.deepEqual(row('split-host-pi-tui-runtime'), { id: 'split-host-pi-tui-runtime', disabled: false },
    'the Host-only overlay enables the row without re-declaring it or its config')
  assert.equal(BUNDLE_ROWS.filter(candidate => candidate.name === '@xmoon76/dsh-pi-tui/host-runtime').length, 1,
    'one built-in Host Runtime Loader row across the bundle')
  assert.equal(OVERLAY_ROWS.filter(candidate => candidate.name === '@xmoon76/dsh-pi-tui/host-runtime').length, 0,
    'the command-line overlay must never declare the Host Runtime row')
  assert.equal(OVERLAY_ROWS.some(candidate => /file-reference-host|terminal-progress-host/u.test(candidate.name ?? '')),
    false, 'the private features must not be independent Loader rows')
  assert.equal(row('split-host-session-controller').config, undefined)
  assert.deepEqual(BUNDLE_ROWS.find(candidate => candidate.id === 'workspace-files')?.config, { nativeOpen: false })
  // The exact thirteen-row dependency contract, including the four in-place overrides.
  assertHostExecutionInject(OVERLAY_ENTRIES)
})

test('the bundle owns ONE stable official Workspace Controller row the Host overlay retunes in place', () => {
  assertWorkspaceComposition(BUNDLE_ENTRIES, OVERLAY_ENTRIES)
  assertDirectoryBrowseComposition(BUNDLE_ENTRIES, OVERLAY_ENTRIES)
})

test('the protected Workspace composition rejects a tuiStartup gate carried into the Host-only override', () => {
  // Negative control 4: the Host row must not depend on the mutable startup
  // provider (a `tuiStartup` reload would dispose the Host Workspace owner).
  const gatedOverlay = OVERLAY_ENTRIES.map(entry =>
    entry.insert === undefined && entry.id === 'workspace-controller'
      ? { ...entry, name: WORKSPACE_CONTROLLER_PACKAGE, inject: ['tuiStartup'] }
      : entry)
  assert.throws(
    () => assertWorkspaceComposition(BUNDLE_ENTRIES, gatedOverlay),
    /workspace-controller|tuiStartup/u,
    'the negative control must reject a reintroduced tuiStartup gate',
  )
})

test('the protected Workspace composition rejects an in-place row that re-declares, disables or duplicates the owner', () => {
  const redeclared = OVERLAY_ENTRIES.map(entry =>
    entry.insert === undefined && entry.id === 'workspace-controller'
      ? { ...entry, name: WORKSPACE_CONTROLLER_PACKAGE }
      : entry)
  assert.throws(
    () => assertWorkspaceComposition(BUNDLE_ENTRIES, redeclared),
    /must not re-declare the package/u,
    'an override that re-declares `name` inserts a second Loader row',
  )
  const disabled = OVERLAY_ENTRIES.map(entry =>
    entry.insert === undefined && entry.id === 'workspace-controller'
      ? { ...entry, disabled: true }
      : entry)
  assert.throws(
    () => assertWorkspaceComposition(BUNDLE_ENTRIES, disabled),
    /must not disable the Workspace Controller/u,
  )
  // A parallel split-host owner is the rejected plan alternative.
  const parallel = OVERLAY_ENTRIES.flatMap(entry => entry.insert === undefined ? [entry] : [{
    ...entry,
    insert: [...entry.insert, { id: 'split-host-workspace-controller', name: WORKSPACE_CONTROLLER_PACKAGE }],
  }])
  assert.throws(
    () => assertWorkspaceComposition(BUNDLE_ENTRIES, parallel),
    /parallel split-host Workspace Controller owner|not INSERT a "@deepseek-ai\/dsh-api-workspace-controller"/u,
  )
  // A second `workspace` registry row is the other duplicate-owner shape.
  const duplicateRegistry = OVERLAY_ENTRIES.flatMap(entry => entry.insert === undefined ? [entry] : [{
    ...entry,
    insert: [...entry.insert, { id: 'workspace-hidden', name: WORKSPACE_REGISTRY_PACKAGE }],
  }])
  assert.throws(
    () => assertWorkspaceComposition(BUNDLE_ENTRIES, duplicateRegistry),
    /not INSERT a "@deepseek-ai\/dsh-workspace" row/u,
  )
})

test('the directory-browse composition rejects a second backend, a native choice and a gated Host row', () => {
  const dropBackend = (entries: readonly OverlayEntry[]): OverlayEntry[] => entries.map(entry =>
    entry.insert === undefined ? entry : { ...entry, insert: entry.insert.filter(candidate => candidate.id !== 'directory-picker') })
  assert.throws(
    () => assertDirectoryBrowseComposition(dropBackend(BUNDLE_ENTRIES), OVERLAY_ENTRIES),
    /exactly one "directory-picker" backend row/u,
    'a bundle without the browse backend has no Host directory read authority',
  )
  const nativeBackend = BUNDLE_ENTRIES.map(entry => entry.insert === undefined ? entry : {
    ...entry,
    insert: entry.insert.map(candidate => candidate.id === 'directory-picker'
      ? { ...candidate, name: '@deepseek-ai/dsh-host-directory-picker-native' }
      : candidate),
  })
  assert.throws(
    () => assertDirectoryBrowseComposition(nativeBackend, OVERLAY_ENTRIES),
    /official browse package/u,
    'the native chooser serves no remote listing primitives',
  )
  const gatedOverlay = OVERLAY_ENTRIES.map(entry =>
    entry.insert === undefined && entry.id === 'directory-picker'
      ? { ...entry, inject: ['tuiStartup'] }
      : entry)
  assert.throws(
    () => assertDirectoryBrowseComposition(BUNDLE_ENTRIES, gatedOverlay),
    /remove only the tuiStartup dependency/u,
    'a Host browse backend must survive the TUI Client',
  )
  const duplicateInsert = OVERLAY_ENTRIES.flatMap(entry => entry.insert === undefined ? [entry] : [{
    ...entry,
    insert: [...entry.insert, { id: 'directory-picker-copy', name: DIRECTORY_PICKER_PACKAGE }],
  }])
  assert.throws(
    () => assertDirectoryBrowseComposition(BUNDLE_ENTRIES, duplicateInsert),
    /must not INSERT/u,
    'a second browse backend row would register the seam twice',
  )
  const declaredController = OVERLAY_ENTRIES.flatMap(entry => entry.insert === undefined ? [entry] : [{
    ...entry,
    insert: [...entry.insert, { id: 'directory-picker-controller', name: '@deepseek-ai/dsh-api-workspace-controller' }],
  }])
  assert.throws(
    () => assertDirectoryBrowseComposition(BUNDLE_ENTRIES, declaredController),
    /must stay the Workspace Controller child plugin/u,
  )
})

test('the protected thirteen-row dependency assertion rejects a reintroduced tuiStartup', () => {
  const reintroduced = OVERLAY_ENTRIES.map(entry => entry.insert === undefined ? entry : {
    ...entry,
    insert: entry.insert.map(candidate => candidate.id === 'split-host-turn-outline'
      ? { ...candidate, inject: [...(candidate.inject ?? []), 'tuiStartup'] }
      : candidate),
  })
  assert.throws(
    () => assertHostExecutionInject(reintroduced),
    /split-host-turn-outline/u,
    'the negative control must fail on the protected row id',
  )
})

test('the protected thirteen-row dependency assertion rejects a duplicated protected row', () => {
  const insertEntry = OVERLAY_ENTRIES.find(entry => entry.insert !== undefined)
  const insertRows = insertEntry?.insert
  assert.ok(insertRows !== undefined, 'the overlay must insert the Host execution rows')
  const protectedRow = insertRows.find(candidate => candidate.id === 'split-host-turn-outline')
  assert.ok(protectedRow !== undefined, 'the negative control needs one real protected row to duplicate')
  const duplicated = OVERLAY_ENTRIES.map(entry => entry === insertEntry
    ? { ...entry, insert: [...insertRows, protectedRow] }
    : entry)
  assert.throws(
    () => assertHostExecutionInject(duplicated),
    /the overlay must own exactly one "split-host-turn-outline" row/u,
    'the negative control must reject the duplicated row itself',
  )
})

const WEB_RUNTIME_ID = 'web-runtime'
const WEB_RUNTIME_PACKAGE = '@deepseek-ai/dsh-web-app'
const CLIENT_MODULES_PACKAGE = '@deepseek-ai/dsh-client-modules'
/** The runtime values the plan fixes: no launcher, no printed token URL, no DSH_WEB_URL. */
const WEB_RUNTIME_CONFIG = { openBrowser: false, printUrl: false, surfaceContext: false }
/** Packages whose ONE Host authority already exists; the Web group must not re-declare them. */
const DUPLICATED_HOST_AUTHORITY_PACKAGES: readonly string[] = [
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-api-remotes',
  '@deepseek-ai/dsh-client-file-upload',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-settings-controller',
  '@deepseek-ai/dsh-api-terminal-controller',
  ACCOUNT_PACKAGE,
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-host-frontend-static',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-workspace',
  '@deepseek-ai/dsh-api-job-controller',
]

/**
 * The Host authorities that ALREADY exist on the bundle/base rows. Group 2
 * proves each is still owned by exactly ONE row across the bundle patch and the
 * Host-only overlay, so the Web composition can never add a second owner of the
 * same official package.
 */
const HOST_AUTHORITY_OWNERS: ReadonlyArray<{ pkg: string; id: string }> = [
  { pkg: '@deepseek-ai/dsh-workspace', id: 'workspace' },
  { pkg: '@deepseek-ai/dsh-api-workspace-controller', id: 'workspace-controller' },
  { pkg: '@deepseek-ai/dsh-host-webserver', id: 'webserver' },
  { pkg: '@deepseek-ai/dsh-api-job-controller', id: 'job-controller' },
  { pkg: '@deepseek-ai/dsh-client-connection', id: 'split-host-connection' },
  { pkg: '@deepseek-ai/dsh-api-remotes', id: 'split-host-api-remotes' },
  { pkg: '@deepseek-ai/dsh-client-file-upload', id: 'split-host-file-upload' },
  { pkg: '@deepseek-ai/dsh-api-session-controller', id: 'split-host-session-controller' },
  { pkg: '@deepseek-ai/dsh-api-settings-controller', id: 'split-host-settings-controller' },
  { pkg: '@deepseek-ai/dsh-api-terminal-controller', id: 'terminal-controller' },
]

/** The Direct-only Schedule activation prerequisites the Host-only overlay disables. */
const DIRECT_SCHEDULE_PREREQUISITE_IDS: readonly string[] = [
  'pi-tui-direct-connection',
  'pi-tui-direct-file-upload',
  'pi-tui-direct-session-controller',
]

/** The generated bundle-layer declaration of the official Web roster. It is a
 * tracked artifact; `test/tooling/web-access-patch.vitest.mjs` keeps it in sync. */
const WEB_ENTRIES = parseYaml(
  readFileSync(new URL('../../generated/web-access/cordis.patch.yml', import.meta.url), 'utf8'),
  {
    // office-kit's official `!!js` output-directory macro stays a verbatim
    // expression string, exactly like the same row in the Host-only overlay.
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  },
) as OverlayEntry[]

/** The generated Web roster rows (the ONE bundle declaration the toggle drives). */
function webRosterGroup(entries: readonly { readonly insert?: readonly OverlayRow[] }[] = WEB_ENTRIES): readonly OverlayRow[] {
  const groups = entries.filter(entry => entry.insert !== undefined)
  assert.equal(groups.length, 1, 'the generated Web patch must declare exactly ONE insert group')
  return groups[0].insert ?? []
}

/** The roster rows whose official non-desktop values the Host-only overlay
 * fixes in place (no volatile Settings form in the pinned family). */
const WEB_FIXED_OVERRIDE_IDS = ['web-runtime', 'office-kit', 'skill-office'] as const

/**
 * The S5-PR5 official additions: each is an ONE-owner row of the shared
 * composition, so a roster that loses one of them is an incomplete Web graph
 * rather than a shorter list.
 */
const PR5_REQUIRED_WEB_ROWS: ReadonlyArray<{ readonly id: string; readonly name: string }> = [
  { id: 'ui-file-actions', name: '@deepseek-ai/dsh-client-ui-file-actions' },
  { id: 'message-quotes', name: '@deepseek-ai/dsh-message-quotes' },
  { id: 'workspace-changes', name: '@deepseek-ai/dsh-workspace-changes' },
]

/**
 * The rc.5 Web-only Host providers this PR restores: each package must have
 * exactly ONE row in the roster. Config values are validated by the runtime
 * Loader composition (the official plugin schemas reject invalid values), not
 * frozen as a generic per-row snapshot here.
 */
const RC5_WEB_HOST_PROVIDERS: ReadonlyArray<{ readonly id: string; readonly name: string }> = [
  { id: 'message-feedback', name: '@deepseek-ai/dsh-message-feedback' },
  { id: 'open-in-app', name: '@deepseek-ai/dsh-host-open-in-app' },
  { id: 'session-reference', name: '@deepseek-ai/dsh-session-reference' },
  { id: 'plugin-inventory', name: '@deepseek-ai/dsh-host-plugin-inventory' },
]

/**
 * Group 1 — the real generated Web layer's semantic contract: default-OFF,
 * unique id/package ownership, the three fixed non-user values, the required
 * official additions/providers, provider-before-consumer order, and the
 * absence of the already-owned Workspace Controller authority. It does not
 * compare against a second hand-written roster: the generated layer and the
 * production table are checked against each other below.
 */
function assertWebRoster(web: readonly OverlayRow[]): void {
  const ids = web.map(candidate => candidate.id)
  assert.equal(new Set(ids).size, ids.length, 'a duplicated Web row would activate one package twice')
  const names = web.map(candidate => candidate.name)
  assert.equal(new Set(names).size, names.length, 'a duplicated Web package would be activated twice')
  for (const candidate of web) {
    assert.equal(candidate.disabled, true, `the "${candidate.id}" Web row must stay disabled by default`)
    if (candidate.id === WEB_RUNTIME_ID) {
      assert.equal(candidate.name, WEB_RUNTIME_PACKAGE)
      assert.deepEqual(candidate.inject, ['webServer'],
        'web-runtime must inject the existing webserver, not a second listener')
      assert.deepEqual(candidate.config, WEB_RUNTIME_CONFIG,
        'web-runtime must stay silent: no browser launch, no printed token URL, no DSH_WEB_URL')
      continue
    }
    if (candidate.id === 'skill-office') {
      // Official non-desktop value: the user's Python, never a
      // workspace-dependencies runtime this Host-only profile does not mount.
      assert.deepEqual(candidate.config, { pythonEnvironment: 'user' })
      continue
    }
    if (candidate.id === 'office-kit') {
      // Official macro: output stays under the Host's own DSH home.
      assert.deepEqual(candidate.config, { outputDirectory: "dshHomePath('office-kit', 'outputs')" })
      continue
    }
    // Other official rows own their inject/config declaration shape. Do not
    // freeze that shape with a generic `undefined` assertion: the official
    // rc.5 modules may legitimately carry deployment config (message-feedback,
    // open-in-app) and their schemas own validation.
  }
  assert.ok(ids.includes(WEB_RUNTIME_ID), 'the Web runtime row is required')
  for (const required of PR5_REQUIRED_WEB_ROWS) {
    const owners = web.filter(candidate => candidate.name === required.name)
    assert.equal(owners.length, 1, `exactly ONE Web row must load "${required.name}", found ${String(owners.length)}`)
    assert.equal(owners[0].id, required.id, `"${required.name}" must be owned by the "${required.id}" row`)
  }
  for (const required of RC5_WEB_HOST_PROVIDERS) {
    const owners = web.filter(candidate => candidate.name === required.name)
    assert.equal(owners.length, 1, `exactly ONE Web row must load "${required.name}", found ${String(owners.length)}`)
    assert.equal(owners[0].id, required.id, `"${required.name}" must be owned by the "${required.id}" row`)
  }
  const providerIndex = ids.indexOf('workspace-changes')
  const consumerIndex = ids.indexOf('ui-deliverables')
  assert.ok(providerIndex >= 0 && consumerIndex >= 0 && providerIndex < consumerIndex,
    'the "workspace-changes" provider must precede its "ui-deliverables" consumer')
  assert.equal(ids.includes('ui-deliverables'), true, 'the official deliverables UI row belongs to the roster')
  assert.equal(ids.includes('terminal-controller'), false,
    'the shared terminal controller belongs to the Host composition, never to the Web toggle roster')
  assert.equal(ids.includes('workspace-controller'), false,
    'the Workspace Controller authority already exists: the Web declaration must not add a second one')
  assert.equal(names.includes(WORKSPACE_CONTROLLER_PACKAGE), false,
    'the Workspace Controller package already exists: the Web declaration must not re-declare it')
}

/**
 * Group 2 — Host owner de-duplication: the Web declaration adds rows, never a
 * second owner of an authority this Host already publishes, and the Host-only
 * overlay never re-declares a Web row (that would block the official
 * ConfigEditor from persisting it).
 */
function assertWebOwnerDedupe(
  bundleEntries: readonly OverlayEntry[],
  webEntries: readonly { readonly insert?: readonly OverlayRow[] }[],
  overlayEntries: readonly OverlayEntry[],
): void {
  const web = webRosterGroup(webEntries)
  const webPackages = new Set(web.map(candidate => candidate.name))
  for (const name of DUPLICATED_HOST_AUTHORITY_PACKAGES) {
    assert.equal(webPackages.has(name), false, `the Web declaration must not re-declare the existing "${name}" authority`)
  }
  const bundle = bundleEntries.flatMap(entry => entry.insert ?? [entry])
  const overlayRows = overlayEntries.flatMap(entry => entry.insert ?? [entry])
  const composed = [...bundle, ...web, ...overlayRows]
  // Rows the overlay disables are DECLARED but never mount in a Host-only PID.
  // The one-owner property is therefore about ENABLED rows: the bundle's
  // Direct-only Schedule activation prerequisites exist statically and are
  // switched off here, so the split-host row remains the only real owner.
  const overlayDisabled = new Set(overlayEntries.filter(entry => entry.disabled === true).map(entry => entry.id))
  const enabled = composed.filter(row => overlayDisabled.has(row.id) === false && row.disabled !== true)
  for (const { pkg, id } of HOST_AUTHORITY_OWNERS) {
    const owners = enabled.filter(row => row.name === pkg)
    assert.equal(owners.length, 1,
      `exactly ONE "${pkg}" enabled row must own the Host authority; found ${owners.map(row => row.id).join(',')}`)
    assert.equal(owners[0].id, id, `the "${pkg}" authority must stay on the enabled "${id}" row`)
  }
  for (const direct of DIRECT_SCHEDULE_PREREQUISITE_IDS) {
    assert.equal(composed.some(row => row.id === direct), false, `retired Direct row "${direct}" must not exist in composed graph`)
  }
  const overlayIds = overlayRows.map(candidate => candidate.id)
  assert.equal(new Set(overlayIds).size, overlayIds.length, 'the Host-only overlay must own exactly one row per id')
  // The generated bundle owns every Web row; the Host overlay owns only the
  // three fixed non-user overrides and must not re-declare a roster row.
  for (const row of web) {
    if (!(WEB_FIXED_OVERRIDE_IDS as readonly string[]).includes(row.id)) {
      assert.equal(overlayIds.includes(row.id), false,
        `the Host-only overlay must not re-declare the Web row "${row.id}"`)
    }
  }
  for (const id of WEB_FIXED_OVERRIDE_IDS) {
    const overrides = overlayRows.filter(row => row.id === id)
    assert.equal(overrides.length, 1, `the Host-only overlay must own exactly one fixed "${id}" override`)
    assert.equal(overrides[0].name, undefined, `the "${id}" override must not re-declare its package`)
    assert.equal(overrides[0].inject, undefined, `the "${id}" override must not re-declare injects`)
    assert.equal(overrides[0].disabled, undefined, `the "${id}" override must not change the toggle default`)
  }
  for (const name of [WEB_RUNTIME_PACKAGE, CLIENT_MODULES_PACKAGE]) {
    assert.equal(composed.filter(candidate => candidate.name === name).length, 1,
      `exactly ONE "${name}" row may exist across the composed declaration`)
  }
  // The fallback owns the only SPA seat, so it arrives through web-runtime
  // alone; a declared row would be a second static owner.
  assert.equal(bundle.some(candidate => candidate.name === '@deepseek-ai/dsh-host-frontend-static'), false,
    'the Direct bundle must not mount the Web static owner')
  assert.equal(composed.some(candidate => candidate.name === '@deepseek-ai/dsh-host-frontend-static'), false,
    'the fallback is web-runtime-owned: no separate frontend-static row may be declared')
}

test('the bundle declares the official Web rows DEFAULT-DISABLED and the Host overlay only fixes three non-user values', () => {
  assertWebRoster(webRosterGroup())
  // The main Direct patch file never re-declares a Web row; the generated
  // layer is the ONE Loader source.
  for (const { id } of PI_TUI_WEB_ACCESS_ROWS) {
    assert.equal(BUNDLE_ROWS.some(row => row.id === id), false,
      `the main bundle patch must not declare the Web row "${id}"`)
  }
  const expectedFixedConfig: Readonly<Record<typeof WEB_FIXED_OVERRIDE_IDS[number], Record<string, unknown>>> = {
    'web-runtime': { openBrowser: false, printUrl: false, surfaceContext: false },
    'office-kit': { outputDirectory: "dshHomePath('office-kit', 'outputs')" },
    'skill-office': { pythonEnvironment: 'user' },
  }
  for (const id of WEB_FIXED_OVERRIDE_IDS) {
    const fixed = row(id)
    assert.deepEqual(fixed.config, expectedFixedConfig[id],
      `the Host-only "${id}" override must keep the roster's exact official value`)
  }
  // The composition is static: no production switch selects these rows.
  assert.doesNotMatch(HOST_ONLY_PATCH, /WEB_ENABLED|M5_WEB_MODE|--web\b/u,
    'the overlay must not introduce a user-facing Web switch')
})

test('the Web composition reuses the existing Host authorities instead of declaring a second owner', () => {
  assertWebOwnerDedupe(BUNDLE_ENTRIES, WEB_ENTRIES, OVERLAY_ENTRIES)
})

/**
 * M5-W PR-B — the runtime toggle's roster must BE the bundle declaration.
 *
 * The service owns a frozen table of official Web rows (id + package) because it
 * flips those exact rows at runtime. This assertion compares that table with
 * the real generated `generated/web-access/cordis.patch.yml` insert, so a
 * silently added, dropped, renamed or reordered declaration cannot leave the
 * toggle driving a different graph than the Host booted.
 */
function assertWebAccessRoster(web: readonly OverlayRow[]): void {
  assert.deepEqual(PI_TUI_WEB_ACCESS_ROWS.map(row => row.id), web.map(row => row.id),
    'the toggle roster must be the bundle roster: same ids, same order')
  assert.deepEqual(PI_TUI_WEB_ACCESS_ROWS.map(row => row.name), web.map(row => row.name),
    'the toggle roster must keep every row`s official package')
  const ids = PI_TUI_WEB_ACCESS_ROWS.map(row => row.id)
  assert.equal(new Set(ids).size, ids.length, 'the toggle roster must not repeat a row id')
  for (const row of web) {
    assert.equal(row.disabled, true, `the "${row.id}" row must start disabled for the toggle to enable it`)
  }
}

test('the runtime toggle owns exactly the bundle Web roster', () => {
  assertWebAccessRoster(webRosterGroup())
})

/** Build a generated-web patch layer from a mutated roster (negative control). */
function webEntriesOf(rows: readonly OverlayRow[]): readonly { readonly insert: readonly OverlayRow[] }[] {
  return [{ insert: rows }]
}

test('the toggle roster assertion rejects a missing, renamed, duplicated or foreign row', () => {
  const web = webRosterGroup()
  const mutateWeb = (
    mutate: (rows: readonly OverlayRow[]) => readonly OverlayRow[],
  ): readonly OverlayRow[] => mutate(web)
  // Drift 1: a removed declaration row would make the toggle's table name
  // a row this Host never mounts.
  assert.throws(
    () => assertWebAccessRoster(mutateWeb(rows => rows.filter(row => row.id !== 'ui-plan'))),
    /same ids, same order/u,
  )
  // Drift 2: the same id pointed at a different official package.
  assert.throws(
    () => assertWebAccessRoster(mutateWeb(rows => rows.map(row =>
      row.id === WEB_RUNTIME_ID ? { ...row, name: '@deepseek-ai/dsh-host-webserver' } : row))),
    /official package/u,
  )
  // Drift 3: a duplicated graph composer would register the browser module
  // table twice.
  assert.throws(
    () => assertWebAccessRoster(mutateWeb(rows => [...rows, { id: 'modules', name: CLIENT_MODULES_PACKAGE, disabled: true }])),
    /same ids, same order|repeat a row id/u,
  )
  // Drift 4: a protected Host owner inside the roster would be disposed by the
  // toggle. The exactly-one-owner rule rejects it before the toggle can.
  assert.throws(
    () => assertWebOwnerDedupe(BUNDLE_ENTRIES, webEntriesOf([...web, {
      id: 'workspace-controller-copy', name: WORKSPACE_CONTROLLER_PACKAGE, disabled: true,
    }]), OVERLAY_ENTRIES),
    /must not re-declare the existing "@deepseek-ai\/dsh-api-workspace-controller"|exactly ONE "@deepseek-ai\/dsh-api-workspace-controller"/u,
  )
})

test('the Web composition assertion rejects a re-enabled row, a browser launch and duplicate owners', () => {
  const web = webRosterGroup()
  const mutateWeb = (
    mutate: (rows: readonly OverlayRow[]) => readonly OverlayRow[],
  ): readonly { readonly insert: readonly OverlayRow[] }[] => webEntriesOf(mutate(web))
  // Drift 1: the runtime row enabled by default would open a Web surface the
  // product has not shipped.
  assert.throws(
    () => assertWebRoster(webRosterGroup(mutateWeb(rows =>
      rows.map(row => row.id === WEB_RUNTIME_ID ? { ...row, disabled: false } : row)))),
    /web-runtime.*disabled by default/u,
  )
  // Drift 2: the official runtime defaults would launch a browser and print a
  // token-bearing URL from the Host log.
  assert.throws(
    () => assertWebRoster(webRosterGroup(mutateWeb(rows =>
      rows.map(row => row.id === WEB_RUNTIME_ID
        ? { ...row, config: { ...WEB_RUNTIME_CONFIG, openBrowser: true } }
        : row)))),
    /web-runtime must stay silent/u,
  )
  // Drift 3: a second Workspace Controller inside the Web declaration is the
  // second owner the plan forbids (it already exists as an in-place override).
  assert.throws(
    () => assertWebOwnerDedupe(BUNDLE_ENTRIES, mutateWeb(rows => [...rows, {
      id: 'workspace-controller', name: WORKSPACE_CONTROLLER_PACKAGE, disabled: true,
    }]), OVERLAY_ENTRIES),
    /exactly one row per id|re-declare the existing "@deepseek-ai\/dsh-api-workspace-controller"/u,
  )
  // Drift 4: a duplicated graph composer registers the browser module table
  // twice.
  assert.throws(
    () => assertWebOwnerDedupe(BUNDLE_ENTRIES, mutateWeb(rows => [...rows, {
      id: 'modules-again', name: CLIENT_MODULES_PACKAGE, disabled: true,
    }]), OVERLAY_ENTRIES),
    /exactly ONE "@deepseek-ai\/dsh-client-modules"/u,
  )
  // The mandatory Client dependency closure is proved separately from the
  // real installed manifests by `assertMandatoryClientInjectClosure` below.
  // Drift 7/8: a second `connection`/`api-remotes` owner in the Web declaration
  // (or at the top level) is the duplicate Host authority this composition
  // forbids.
  for (const [suffix, authority] of [
    ['connection-copy', '@deepseek-ai/dsh-client-connection'],
    ['api-remotes-copy', '@deepseek-ai/dsh-api-remotes'],
  ] as const) {
    assert.throws(
      () => assertWebOwnerDedupe(BUNDLE_ENTRIES, mutateWeb(rows => [...rows, {
        id: suffix, name: authority, disabled: true,
      }]), OVERLAY_ENTRIES),
      /must not re-declare the existing|exactly ONE/u,
      `a second "${authority}" row must fail the owner de-duplication`,
    )
  }
  assert.throws(
    () => assertWebOwnerDedupe(BUNDLE_ENTRIES, WEB_ENTRIES, [...OVERLAY_ENTRIES, {
      id: 'api-remotes-copy', name: '@deepseek-ai/dsh-api-remotes',
    }]),
    /exactly ONE "@deepseek-ai\/dsh-api-remotes"/u,
    'a top-level second api-remotes row must fail the owner de-duplication',
  )
})

/**
 * The official Client UIs whose declared `dsh.client.inject` closure the Web
 * roster must satisfy. The manifests are read from the REAL installed npm
 * packages of the pinned DSH family, anchored at the official Web bundle that
 * declares them — never from a hand-written dependency list.
 */
const OFFICIAL_CLIENT_UI_PACKAGES = [
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-attachment',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-sidebar-documentpreview',
  '@deepseek-ai/dsh-client-ui-open-in-app',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-deliverables',
  // S5-PR5 additions: their real manifests prove the official packages resolve
  // from the pinned family and that their inject closure is satisfied by the
  // roster below.
  '@deepseek-ai/dsh-client-ui-file-actions',
  '@deepseek-ai/dsh-message-quotes',
  // Every shipped consumer of the two new mandatory Client dependencies.
  '@deepseek-ai/dsh-client-ui-commands',
  '@deepseek-ai/dsh-client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-plugin-manager',
  '@deepseek-ai/dsh-client-ui-reference',
  '@deepseek-ai/dsh-client-ui-skill',
  '@deepseek-ai/dsh-client-ui-message-feedback',
  '@deepseek-ai/dsh-client-ui-model-selection',
  '@deepseek-ai/dsh-client-ui-permission-presets',
] as const

/** The mandatory Client packages whose only owner is one Web-only roster row. */
const MANDATORY_CLIENT_DEPENDENCY_PACKAGES = [
  '@deepseek-ai/dsh-client-ui-context-menu',
  '@deepseek-ai/dsh-client-ui-file-drag',
  '@deepseek-ai/dsh-client-input-trigger',
  '@deepseek-ai/dsh-client-commands',
] as const

/** Only the two newly prescribed owner rows carry an intentional roster-order contract. */
const ORDERED_CLIENT_DEPENDENCY_PACKAGES: readonly string[] = [
  '@deepseek-ai/dsh-client-input-trigger',
  '@deepseek-ai/dsh-client-commands',
]

/** The installed official Web-bundle manifest, the anchor of the Client family. */
function officialWebAppManifest(): { readonly version: string } {
  const anchor = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-web-app/package.json')
  return JSON.parse(readFileSync(anchor, 'utf8')) as { readonly version: string }
}

/** Read an installed official package manifest through the Web bundle dependency graph. */
function officialPackageVersion(pkg: string): string {
  const anchor = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-web-app/package.json')
  const manifestPath = createRequire(anchor).resolve(`${pkg}/package.json`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { readonly version?: unknown }
  assert.equal(typeof manifest.version, 'string', `the official "${pkg}" manifest must declare its version`)
  return manifest.version as string
}

/**
 * Read one installed official manifest's `dsh.client.inject` list. A missing
 * package, an unreadable manifest or an unknown shape fails closed instead of
 * being treated as "no dependencies".
 */
function readOfficialClientInject(pkg: string): { readonly version: string; readonly inject: readonly string[] } {
  const anchor = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-web-app/package.json')
  const manifestPath = createRequire(anchor).resolve(`${pkg}/package.json`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    readonly version?: unknown
    readonly dsh?: { readonly client?: { readonly inject?: unknown } }
  }
  assert.equal(typeof manifest.version, 'string', `the official "${pkg}" manifest must declare its version`)
  const inject = manifest.dsh?.client?.inject
  assert.ok(
    Array.isArray(inject) && inject.every(entry => typeof entry === 'string' && entry.length > 0),
    `the official "${pkg}" manifest must declare a string "dsh.client.inject" list`,
  )
  return { version: manifest.version as string, inject }
}

/**
 * The official Client inject closure, shared by the positive assertion and its
 * negative control: every mandatory dependency some shipped official UI
 * declares must be owned by exactly ONE Web roster row, declared default-OFF.
 */
function assertMandatoryClientInjectClosure(
  web: readonly OverlayRow[],
  manifests: ReadonlyMap<string, readonly string[]>,
): void {
  for (const dependency of MANDATORY_CLIENT_DEPENDENCY_PACKAGES) {
    const consumers = [...manifests]
      .filter(([, inject]) => inject.includes(dependency))
      .map(([pkg]) => pkg)
    assert.ok(consumers.length > 0,
      `no shipped official Client UI declares "${dependency}"; the mandatory dependency list is stale`)
    for (const consumer of consumers) {
      const owners = web.filter(row => row.name === dependency)
      assert.equal(owners.length, 1,
        `"${consumer}" injects "${dependency}": exactly ONE Web row must load it, found ${String(owners.length)}`)
      const owner = owners[0] as OverlayRow
      assert.equal(owner.disabled, true,
        `the "${owner.id}" row serving "${dependency}" must start disabled so only the toggle mounts it`)
      if (ORDERED_CLIENT_DEPENDENCY_PACKAGES.includes(dependency)) {
        const ownerIndex = web.indexOf(owner)
        const consumerIndex = web.findIndex(row => row.name === consumer)
        assert.ok(consumerIndex >= 0, `the Web roster must own the "${consumer}" consumer row`)
        assert.ok(ownerIndex < consumerIndex,
          `the "${dependency}" owner must precede its "${consumer}" consumer in the roster`)
      }
    }
  }
}

test('the Web roster satisfies the official Client inject closure of the pinned npm family', () => {
  const webApp = officialWebAppManifest()
  const pinned = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    readonly devDependencies: Readonly<Record<string, string>>
  }).devDependencies['@deepseek-ai/dsh-web-app']
  assert.equal(webApp.version, pinned,
    'the installed official Web bundle must be the DSH family this repository pins')
  for (const pkg of [DELIVERABLE_GUIDANCE_PACKAGE, OFFICE_PACKAGE, HARNESS_DEV_CONTEXT_PACKAGE]) {
    assert.equal(officialPackageVersion(pkg), webApp.version,
      `the official "${pkg}" must resolve from the pinned Web bundle dependency family`)
  }
  const manifests = new Map<string, readonly string[]>()
  for (const pkg of OFFICIAL_CLIENT_UI_PACKAGES) {
    const manifest = readOfficialClientInject(pkg)
    assert.equal(manifest.version, webApp.version,
      `the official "${pkg}" must come from the same pinned DSH family as the Web bundle`)
    manifests.set(pkg, manifest.inject)
  }
  const web = webRosterGroup()
  assertMandatoryClientInjectClosure(web, manifests)
  // The two mandatory rows own their package exactly once and are plain rows:
  // no local inject/config override, no feature configuration.
  for (const dependency of MANDATORY_CLIENT_DEPENDENCY_PACKAGES) {
    const owners = web.filter(row => row.name === dependency)
    assert.equal(owners.length, 1, `the Web roster must own exactly one "${dependency}" row`)
    assert.equal(owners[0].inject, undefined, `"${dependency}" keeps its own official manifest injects`)
    assert.equal(owners[0].config, undefined, `"${dependency}" carries no local feature configuration`)
  }
  // Negative control: the SAME closure assertion rejects a roster that dropped
  // either mandatory dependency.
  for (const dependency of MANDATORY_CLIENT_DEPENDENCY_PACKAGES) {
    assert.throws(
      () => assertMandatoryClientInjectClosure(web.filter(row => row.name !== dependency), manifests),
      /exactly ONE Web row must load it/u,
      `dropping "${dependency}" from the Web roster must fail the inject-closure assertion`,
    )
  }
  for (const dependency of ORDERED_CLIENT_DEPENDENCY_PACKAGES) {
    const owner = web.find(row => row.name === dependency)!
    const moved = web.filter(row => row !== owner)
    const consumerIndex = moved.findIndex(row => row.name === '@deepseek-ai/dsh-client-ui-conversation')
    moved.splice(consumerIndex + 1, 0, owner)
    assert.throws(
      () => assertMandatoryClientInjectClosure(moved, manifests),
      /owner must precede its/u,
      `misordering "${dependency}" after a consumer must fail the inject-closure assertion`,
    )
  }
})

test('the main Direct patch retains its own loopback listener and startup gates', () => {
  const webserver = BUNDLE_ROWS.find(row => row.id === 'webserver')
  assert.deepEqual(webserver?.config, { host: '127.0.0.1', port: 0 },
    'Direct keeps the loopback listener with an OS-assigned port')
  assert.deepEqual(webserver?.inject, ['tuiStartup'], 'Direct keeps its own command-line startup gate')
  assert.equal(BUNDLE_ROWS.some(row => row.name === WEB_RUNTIME_PACKAGE), false,
    'the main Direct patch declares no Web runtime row')
})

interface FixtureRow {
  readonly options: { readonly id: string; readonly name: string; readonly disabled?: boolean }
  readonly fiber?: { readonly state: number; readonly uid?: number }
}

/**
 * One distinct fake Loader fiber UID per row id. A status that caches,
 * serializes or invents a UID therefore cannot match the live row object.
 */
const ROW_FIBER_UIDS = new Map<string, number>()

function rowUid(id: string): number {
  const known = ROW_FIBER_UIDS.get(id)
  if (known !== undefined) return known
  const next = 1000 + ROW_FIBER_UIDS.size
  ROW_FIBER_UIDS.set(id, next)
  return next
}

/** The baseline row set every Host-only Profile must expose as ACTIVE. */
function baselineRows(): FixtureRow[] {
  const active = (id: string, name: string, withUid = true): FixtureRow => ({
    options: { id, name },
    fiber: withUid ? { state: 2, uid: rowUid(id) } : { state: 2 },
  })
  return [
    active('agent', '@deepseek-ai/dsh-agent'),
    active('session', '@deepseek-ai/dsh-session'),
    active('job-controller', '@deepseek-ai/dsh-api-job-controller'),
    active('typert-gateway', '@deepseek-ai/dsh-api-gateway'),
    active('split-host-connection', '@deepseek-ai/dsh-client-connection'),
    active('split-host-api-remotes', '@deepseek-ai/dsh-api-remotes'),
    active('pi-tui-performance-host', '@xmoon76/dsh-pi-tui/performance-host'),
    active('pi-tui-visual-tools', '@xmoon76/dsh-pi-tui/visual-tools'),
    // The bundle's two official Workspace owners and the ONE browse backend the
    // Workspace Controller's child reads through, all ACTIVE exactly once.
    active('workspace', WORKSPACE_REGISTRY_PACKAGE),
    active('workspace-controller', WORKSPACE_CONTROLLER_PACKAGE),
    active('directory-picker', DIRECTORY_PICKER_PACKAGE),
    // The rc.2 base bundle publishes the ONE concrete account owner; the
    // Host-only overlay reuses it in place and must never insert a second row.
    active('deepseek-account', ACCOUNT_PACKAGE),
    ...FOUNDATION_ROWS.map(({ id, name }) => active(id, name)),
    ...['tui-app', 'pi-tui-extension-host', 'pi-tui-builtins'].map(id => ({
      options: { id, name: id, disabled: true },
    })),
  ]
}

function typertService(serviceKey: string, namespace: string): { typertRemote: { serviceKey: string; namespace: string } } {
  return { typertRemote: { serviceKey, namespace } }
}

/** Build the minimal reflect/loader shape the Host readiness audit consumes. */
function hostContext(rows: FixtureRow[], overrides: Record<string, unknown> = {}): Context {
  const services = new Map<string, unknown>()
  for (const service of REMOTE_HOST_PREREQUISITE_SERVICES) services.set(service, {})
  services.set('connection', {})
  // The official process-global inspect registry: the readiness audit reads its
  // live provider directory, not the row name alone.
  services.set('cordisInspect', {
    list: () => ['Service', 'Event', 'Config', 'Runtime', 'Tool'].map(id => ({ platform: 'host', id })),
  })
  services.set('webServer', {
    host: '127.0.0.1',
    port: 4567,
    protocol: 'http:',
    getOrigin: () => 'http://127.0.0.1:4567',
  })
  services.set('sessionController', typertService('sessionController', 'session'))
  services.set('fileUploads', typertService('fileUploads', 'fileUploads'))
  services.set('settingsController', typertService('settingsController', 'settings'))
  services.set('modelController', typertService('modelController', 'models'))
  services.set('deepseekAccount', typertService('deepseekAccount', 'account'))
  // The official Workspace Controller's REAL binding shape: the Host publishes
  // `workspaceController` under the `workspace` namespace.
  services.set('workspaceController', typertService('workspaceController', 'workspace'))
  // The Workspace Controller's own child Remote owner of the `directoryPicker`
  // namespace, published under the child service key.
  services.set('directoryPickerController', typertService('directoryPickerController', 'directoryPicker'))
  services.set('piTuiFileReferences', {})
  services.set('piTuiTerminalProgress', { records: new Map() })
  services.set('piTuiWebAccess', {})
  services.set('piTuiRemoteAccess', {})
  services.set('piTuiRemoteClient', {})
  services.set('piTuiAcpAccess', {})
  services.set('piTuiSkills', { activeSubscriptions: 0 })
  services.set('piTuiAuthorization', { activeAttempts: 0 })
  services.set(PI_TUI_CREDENTIAL_RECORDS_NAMESPACE, {})
  services.set(PI_TUI_SESSION_POLICY_NAMESPACE, {})
  services.set(PI_TUI_DEFAULT_MODEL_NAMESPACE, {})
  services.set(PI_TUI_SCOPED_CONTRIBUTIONS_OWNER, {})
  services.set(PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE, {})
  services.set(PI_TUI_HOST_READY_SERVICE, {})
  services.set('piTuiPerformanceReady', {})
  services.set('piTuiPreferences', {})
  for (const [name, value] of Object.entries(overrides)) services.set(name, value)
  const rootFiber = { uid: 1 }
  const ownerPlugin = { name: 'pi-tui-host-runtime-owner', apply() {} }
  const ownerFiber = { state: 2, uid: 99, parent: { fiber: rootFiber } }
  const registry = new Map<unknown, { callback: unknown; fibers: unknown[] }>([
    [ownerPlugin, { callback: ownerPlugin.apply, fibers: [ownerFiber] }],
  ])
  const ctx = {
    reflect: { get: (name: string) => services.get(name) },
    loader: { entries: () => rows, await: async () => undefined },
    fiber: rootFiber,
    [symbols.root]: { fiber: rootFiber, registry },
    __defaultRootOwner: { fiber: ownerFiber, plugin: ownerPlugin } as RootRuntimeOwnerFacts,
  }
  return ctx as unknown as Context
}

function defaultRootOwnerOf(ctx: Context): RootRuntimeOwnerFacts {
  return (ctx as unknown as { readonly __defaultRootOwner: RootRuntimeOwnerFacts }).__defaultRootOwner
}

function collectStatus(
  ctx: Context,
  identity: { readonly profile: string; readonly processStartIdentity?: string } = { profile: 'pi-tui' },
  rootOwner: RootRuntimeOwnerFacts = defaultRootOwnerOf(ctx),
) {
  return collectHostEntryStatus(ctx, identity, rootOwner)
}

test('the Host Cordis inspect registry must expose the five Host providers exactly once', () => {
  const providerRow = FOUNDATION_ROWS.find(row => row.owner === 'cordisHostRunner')
  assert.ok(providerRow !== undefined, 'the inspect provider owner row must be part of the foundation rows')
  // Positive control: the row is ACTIVE and the live registry publishes all
  // five first-party Host providers exactly once.
  const status = collectStatus(hostContext(baselineRows()), { profile: 'pi-tui' })
  assert.deepEqual(status.ownerEntries.cordisHostRunner, ['cordis-host-runner'])
  // A missing provider is not a degraded Ready.
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), {
      cordisInspect: { list: () => ['Service', 'Event', 'Config', 'Runtime'].map(id => ({ platform: 'host', id })) },
    }), { profile: 'pi-tui' }),
    /expected exactly one "Tool" Host Cordis inspect provider, found 0/u,
  )
  // A duplicated provider id is the official registry's own failure mode and
  // must never be reported as Ready.
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), {
      cordisInspect: {
        list: () => [
          { platform: 'host', id: 'Service' }, { platform: 'host', id: 'Event' },
          { platform: 'host', id: 'Config' }, { platform: 'host', id: 'Runtime' }, { platform: 'host', id: 'Tool' },
          { platform: 'host', id: 'Tool' },
        ],
      },
    }), { profile: 'pi-tui' }),
    /expected exactly one "Tool" Host Cordis inspect provider, found 2/u,
  )
  // No registry at all is a Host composition failure, not a skipped check.
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), { cordisInspect: undefined }), { profile: 'pi-tui' }),
    /official cordisInspect registry is not live/u,
  )
  // Client-plane providers do not satisfy the Host requirement.
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), {
      cordisInspect: { list: () => ['Service', 'Event', 'Config', 'Runtime', 'Tool'].map(id => ({ platform: 'client', id })) },
    }), { profile: 'pi-tui' }),
    /expected exactly one "Service" Host Cordis inspect provider, found 0/u,
  )
})

test('the readiness audit passes only when every owner row and binding is real', () => {
  const status = collectStatus(hostContext(baselineRows()), { profile: 'pi-tui' })
  assert.equal(status.phase, 'ready')
  assert.equal(status.sessionOpen, false, 'Host RPC readiness is not an open Client Session')
  assert.equal(status.terminalProgressWatches, 0, 'the Host reports no live terminal-progress watch')
  assert.equal(status.skillInvalidationWatches, 0, 'the Host reports no live private Skills subscription')
  assert.deepEqual(status.ownerEntries.piTuiHostRuntimeConfig, ['split-host-pi-tui-runtime'])
  assert.deepEqual(status.rootRuntimeOwner, { fiberUid: 99, parentFiberUid: 1, state: 'active' })
  assert.deepEqual(status.ownerEntries.performance, ['pi-tui-performance-host'])
  assert.deepEqual(status.ownerEntries.visualTools, ['pi-tui-visual-tools'])
  // The ONE official Workspace registry and controller owners.
  assert.deepEqual(status.ownerEntries.workspaceRegistry, ['workspace'])
  assert.deepEqual(status.ownerEntries.workspaceController, ['workspace-controller'])
  assert.deepEqual(status.ownerEntries.directoryPicker, ['directory-picker'])
  assert.equal(status.services.workspaceRegistry, true, 'the official workspaceRegistry service must be live')
  assert.equal(status.services.workspaceController, true, 'the official Workspace Controller service must be live')
  assert.equal(status.services.directoryPickerController, true,
    'the Workspace Controller child directory-picker handler must be live')
  assert.deepEqual(status.ownerEntries.deepseekAccount, ['deepseek-account'])
  assert.equal(status.services.deepseekAccount, true, 'the official deepseekAccount service must be live')
  for (const service of ['messageFeedback', 'pluginInventory', 'sessionReferenceResolver']) {
    assert.equal(Object.hasOwn(status.services, service), false,
      `the Web-only Host service "${service}" must be absent with Web off`)
  }
  for (const { owner, id } of FOUNDATION_ROWS) {
    assert.deepEqual(status.ownerEntries[owner], [id], `${owner} owner row mismatch`)
  }
  const webStatus = collectStatus(hostContext(baselineRows(), {
    messageFeedback: {},
    pluginInventory: {},
    sessionReferenceResolver: {},
  }), { profile: 'pi-tui' })
  for (const service of ['messageFeedback', 'pluginInventory', 'sessionReferenceResolver']) {
    assert.equal(webStatus.services[service], true,
      `the Web-only Host service "${service}" must be reported when Web is enabled`)
  }
})

test('the Workspace owners fail the audit unless each official package is ACTIVE once with a real binding', () => {
  // Control 1: the Controller row disabled or absent -> no degraded ready.
  const disabled = baselineRows().map(candidate => candidate.options.id === 'workspace-controller'
    ? { ...candidate, fiber: { state: 0, uid: rowUid('workspace-controller') } }
    : candidate)
  assert.throws(
    () => collectStatus(hostContext(disabled), { profile: 'pi-tui' }),
    /expected exactly one active workspaceController owner row, found 0/u,
  )
  const absent = baselineRows().filter(candidate => candidate.options.id !== 'workspace-controller')
  assert.throws(
    () => collectStatus(hostContext(absent), { profile: 'pi-tui' }),
    /expected exactly one active workspaceController owner row, found 0/u,
  )
  // Control 2: a readable service object is not a working Workspace API. A
  // missing or different Typert binding must fail the audit.
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), { workspaceController: {} }), { profile: 'pi-tui' }),
    /workspaceController.*Typert binding|workspaceController\/workspace/u,
  )
  assert.throws(
    () => collectStatus(
      hostContext(baselineRows(), { workspaceController: typertService('directoryPickerController', 'directoryPicker') }),
      { profile: 'pi-tui' },
    ),
    /workspaceController.*Typert binding/u,
  )
  // Control 3: a second ACTIVE row of the SAME official package under a
  // different Loader id must fail even though `workspace-controller` is still
  // exactly one row.
  const imposter = baselineRows().concat({
    options: { id: 'split-host-workspace-controller', name: WORKSPACE_CONTROLLER_PACKAGE },
    fiber: { state: 2, uid: rowUid('split-host-workspace-controller') },
  })
  assert.throws(
    () => collectStatus(hostContext(imposter), { profile: 'pi-tui' }),
    /exactly one active workspaceController row for "@deepseek-ai\/dsh-api-workspace-controller" named "workspace-controller"/u,
  )
  // The same duplicate-package rule covers the Registry.
  const duplicateRegistry = baselineRows().concat({
    options: { id: 'workspace-hidden', name: WORKSPACE_REGISTRY_PACKAGE },
    fiber: { state: 2, uid: rowUid('workspace-hidden') },
  })
  assert.throws(
    () => collectStatus(hostContext(duplicateRegistry), { profile: 'pi-tui' }),
    /exactly one active workspaceRegistry row for "@deepseek-ai\/dsh-workspace" named "workspace"/u,
  )
  // A missing Registry row is a Host startup failure, not a degraded ready.
  const missingRegistry = baselineRows().filter(candidate => candidate.options.id !== 'workspace')
  assert.throws(
    () => collectStatus(hostContext(missingRegistry), { profile: 'pi-tui' }),
    /expected exactly one active workspaceRegistry owner row, found 0/u,
  )
})

test('the directory-browse backend fails Ready unless its official row and child binding are ACTIVE', () => {
  // Control 1: a disabled or absent backend row would leave every list verb
  // refusing; that is a startup failure, not a degraded Ready.
  const disabled = baselineRows().map(candidate => candidate.options.id === 'directory-picker'
    ? { ...candidate, fiber: { state: 0, uid: rowUid('directory-picker') } }
    : candidate)
  assert.throws(
    () => collectStatus(hostContext(disabled), { profile: 'pi-tui' }),
    /expected exactly one active directoryPicker owner row, found 0/u,
  )
  const absent = baselineRows().filter(candidate => candidate.options.id !== 'directory-picker')
  assert.throws(
    () => collectStatus(hostContext(absent), { profile: 'pi-tui' }),
    /expected exactly one active directoryPicker owner row, found 0/u,
  )
  // Control 2: the controller can be readable while its child Remote owner is
  // missing; `directoryPicker/list` has no Host handler in that state.
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), { directoryPickerController: {} }), { profile: 'pi-tui' }),
    /directoryPickerController.*Typert binding/u,
  )
  assert.throws(
    () => collectStatus(
      hostContext(baselineRows(), {
        directoryPickerController: typertService('directoryPickerController', 'workspace'),
      }),
      { profile: 'pi-tui' },
    ),
    /directoryPickerController.*Typert binding/u,
  )
  // Control 3: a second ACTIVE row of the SAME official browse package under
  // another Loader id would register `ctx.directoryPicker` twice.
  const imposter = baselineRows().concat({
    options: { id: 'split-host-directory-picker', name: DIRECTORY_PICKER_PACKAGE },
    fiber: { state: 2, uid: rowUid('split-host-directory-picker') },
  })
  assert.throws(
    () => collectStatus(hostContext(imposter), { profile: 'pi-tui' }),
    /exactly one active directoryPicker row for "@deepseek-ai\/dsh-host-directory-picker-browse" named "directory-picker"/u,
  )
})

test('the Host account owner fails Ready without one exact package row and account binding', () => {
  const id = 'deepseek-account'
  const disabled = baselineRows().map(candidate => candidate.options.id === id
    ? { ...candidate, fiber: { state: 0, uid: rowUid(id) } }
    : candidate)
  assert.throws(
    () => collectStatus(hostContext(disabled), { profile: 'pi-tui' }),
    /expected exactly one active deepseekAccount owner row, found 0/u,
  )
  const absent = baselineRows().filter(candidate => candidate.options.id !== id)
  assert.throws(
    () => collectStatus(hostContext(absent), { profile: 'pi-tui' }),
    /expected exactly one active deepseekAccount owner row, found 0/u,
  )
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), { deepseekAccount: {} }), { profile: 'pi-tui' }),
    /deepseekAccount.*Typert binding/u,
  )
  assert.throws(
    () => collectStatus(
      hostContext(baselineRows(), { deepseekAccount: typertService('otherController', 'other') }),
      { profile: 'pi-tui' },
    ),
    /deepseekAccount.*Typert binding/u,
  )
  const duplicatePackage = baselineRows().concat({
    options: { id: 'deepseek-account-copy', name: ACCOUNT_PACKAGE },
    fiber: { state: 2, uid: rowUid('deepseek-account-copy') },
  })
  assert.throws(
    () => collectStatus(hostContext(duplicatePackage), { profile: 'pi-tui' }),
    /exactly one active deepseekAccount row for.*named "deepseek-account"/u,
  )
})

test('the Host status reports the live Loader fiber UID of each row and never invents one', () => {
  const status = collectStatus(hostContext(baselineRows()), { profile: 'pi-tui' })
  const byId = new Map(status.entries.map(entry => [entry.id, entry]))
  // Positive: every ACTIVE row carries the UID of the live fiber object.
  for (const { id } of FOUNDATION_ROWS) {
    const entry = byId.get(id)
    assert.ok(entry !== undefined, `${id} must appear in the Host status`)
    assert.equal(entry.state, 'active')
    assert.equal(entry.fiberUid, rowUid(id), `${id} must report its live Loader fiber UID`)
  }
  assert.equal(byId.get('agent')?.fiberUid, rowUid('agent'))
  assert.equal(byId.get('deepseek-account')?.fiberUid, rowUid('deepseek-account'))
  assert.equal(byId.get('pi-tui-performance-host')?.fiberUid, rowUid('pi-tui-performance-host'))
  // Negative control: a row whose fiber object has no UID reports NO UID. The
  // status must never substitute an index, a sequence number or a cached id.
  const withoutUid = baselineRows().map(candidate => candidate.options.id === 'split-host-session-stats'
    ? { ...candidate, fiber: { state: 2 } }
    : candidate)
  const degraded = collectStatus(hostContext(withoutUid), { profile: 'pi-tui' })
  const missing = degraded.entries.find(entry => entry.id === 'split-host-session-stats')
  assert.equal(missing?.state, 'active')
  assert.equal(missing?.fiberUid, undefined,
    'a fiber without a UID must not be given a fabricated one')
  // A row that never started has no fiber at all and therefore no UID.
  assert.equal(degraded.entries.find(entry => entry.id === 'tui-app')?.fiberUid, undefined)
})

test('the Host status reports live terminal-progress subscribers, not a cached flag', () => {
  const watched = hostContext(baselineRows(), {
    piTuiTerminalProgress: {
      records: new Map([['watched-session', { subscribers: new Set([{}, {}]) }]]),
    },
  })
  assert.equal(
    collectStatus(watched, { profile: 'pi-tui' }).terminalProgressWatches,
    2,
    'the status must count the actual subscribers in the Host service',
  )
})

test('a missing foundation row, a missing binding or a duplicate row fails the audit', () => {
  for (const { owner, id } of FOUNDATION_ROWS) {
    const rows = baselineRows().filter(candidate => candidate.options.id !== id)
    assert.throws(
      () => collectStatus(hostContext(rows), { profile: 'pi-tui' }),
      new RegExp(`expected exactly one active ${owner} owner row`, 'u'),
      `missing ${id} must fail the audit`,
    )
    // A second active copy of the same row must also fail the exactly-one rule.
    const duplicated = baselineRows().concat({ options: { id, name: 'duplicate' }, fiber: { state: 2, uid: rowUid(id) + 500 } })
    assert.throws(
      () => collectStatus(hostContext(duplicated), { profile: 'pi-tui' }),
      new RegExp(`expected exactly one active ${owner} owner row`, 'u'),
    )
  }

  const inactive = baselineRows().map(candidate => candidate.options.id === 'split-host-settings-controller'
    ? { ...candidate, fiber: { state: 1, uid: rowUid('split-host-settings-controller') } }
    : candidate)
  assert.throws(
    () => collectStatus(hostContext(inactive)),
    /expected exactly one active settingsController owner row/u,
  )

  const missingBindingContext = hostContext(baselineRows(), { sessionController: {} })
  assert.throws(
    () => collectStatus(missingBindingContext, { profile: 'pi-tui' }),
    /sessionController.*Typert binding/u,
  )
  const missingReady = hostContext(baselineRows(), { [PI_TUI_HOST_READY_SERVICE]: undefined })
  assert.throws(
    () => collectStatus(missingReady, { profile: 'pi-tui' }),
    /piTuiHostReady/u,
  )
  const missingPrivateService = hostContext(baselineRows(), { piTuiFileReferences: undefined })
  assert.throws(
    () => collectStatus(missingPrivateService, { profile: 'pi-tui' }),
    /piTuiFileReferences/u,
    'a missing live private service must fail even when the readiness marker exists',
  )
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), { piTuiRemoteAccess: undefined }), { profile: 'pi-tui' }),
    /piTuiRemoteAccess/u,
    'the new remote-access Host service is a Ready prerequisite',
  )
  assert.throws(
    () => collectStatus(hostContext(baselineRows(), { piTuiRemoteClient: undefined }), { profile: 'pi-tui' }),
    /piTuiRemoteClient/u,
    'the remote Client lease authority is a Ready prerequisite',
  )
})

test('an active forbidden TUI row or an enabled-but-absent one fails the declaration audit', () => {
  const activeTui = baselineRows().map(candidate =>
    candidate.options.id === 'tui-app' ? { ...candidate, options: { ...candidate.options, disabled: false }, fiber: { state: 2 } } : candidate)
  assert.throws(
    () => assertHostOnlyComposition(hostContext(activeTui)),
    /forbidden TUI\/Client-UI rows are active|not disabled/u,
  )
  const enabledButAbsent = baselineRows().map(candidate =>
    candidate.options.id === 'pi-tui-builtins' ? { ...candidate, options: { ...candidate.options, disabled: false } } : candidate)
  assert.throws(
    () => assertHostOnlyComposition(hostContext(enabledButAbsent)),
    /not disabled/u,
  )
})

test('cold admission rejects missing, disabled, or misnamed legacy config carrier or missing canonical preferences', () => {
  assert.doesNotThrow(() => assertHostRuntimeColdAdmission(hostContext(baselineRows())))

  const disabled = baselineRows().map(candidate =>
    candidate.options.id === 'split-host-pi-tui-runtime'
      ? { ...candidate, fiber: { state: 0, uid: rowUid('split-host-pi-tui-runtime') } }
      : candidate)
  assert.throws(
    () => assertHostRuntimeColdAdmission(hostContext(disabled)),
    /expected exactly one active piTuiHostRuntimeConfig owner row, found 0/u,
  )

  const missing = baselineRows().filter(candidate => candidate.options.id !== 'split-host-pi-tui-runtime')
  assert.throws(
    () => assertHostRuntimeColdAdmission(hostContext(missing)),
    /expected exactly one active piTuiHostRuntimeConfig owner row, found 0/u,
  )

  const wrongName = baselineRows().map(candidate =>
    candidate.options.id === 'split-host-pi-tui-runtime'
      ? { ...candidate, options: { ...candidate.options, name: '@other/host-runtime' } }
      : candidate)
  assert.throws(
    () => assertHostRuntimeColdAdmission(hostContext(wrongName)),
    /expected exactly one active piTuiHostRuntimeConfig row for "@xmoon76\/dsh-pi-tui\/host-runtime"/u,
  )

  assert.throws(
    () => assertHostRuntimeColdAdmission(hostContext(baselineRows(), { piTuiPreferences: undefined })),
    /canonical "pi-tui-preferences" provider is not live/u,
  )
})

test('root runtime owner verification rejects missing, inactive, wrong-parent, unregistered, or duplicated fibers', () => {
  const ctx = hostContext(baselineRows())
  const validOwner = defaultRootOwnerOf(ctx)
  assert.deepEqual(verifyRootRuntimeOwner(ctx, validOwner), { fiberUid: 99, parentFiberUid: 1, state: 'active' })

  assert.throws(
    () => verifyRootRuntimeOwner(ctx, undefined as unknown as RootRuntimeOwnerFacts),
    /fiber is missing/u,
  )
  assert.throws(
    () => verifyRootRuntimeOwner(ctx, { ...validOwner, fiber: { ...validOwner.fiber, state: 1 } }),
    /not active/u,
  )
  const rootFiber = (ctx as unknown as { readonly [symbols.root]: { readonly fiber: RootRuntimeOwnerFacts['fiber'] } })[symbols.root].fiber
  assert.throws(
    () => verifyRootRuntimeOwner(ctx, { ...validOwner, fiber: { ...rootFiber, state: 2 } as unknown as RootRuntimeOwnerFacts['fiber'] }),
    /direct child|root fiber itself/u,
  )
  assert.throws(
    () => verifyRootRuntimeOwner(ctx, { ...validOwner, fiber: { state: 2, uid: 99, parent: { fiber: { uid: 77 } } } }),
    /direct child of the official Host root fiber/u,
  )
  assert.throws(
    () => verifyRootRuntimeOwner(ctx, { ...validOwner, plugin: { name: 'unregistered', apply() {} } }),
    /not registered on the official Host root/u,
  )

  const dupCtx = hostContext(baselineRows())
  const dupOwner = defaultRootOwnerOf(dupCtx)
  const dupRegistry = (dupCtx as unknown as {
    readonly [symbols.root]: { readonly registry: Map<unknown, { callback: unknown; fibers: unknown[] }> }
  })[symbols.root].registry
  dupRegistry.set(dupOwner.plugin, {
    callback: (dupOwner.plugin as { apply: unknown }).apply,
    fibers: [dupOwner.fiber, { state: 2, uid: 100, parent: dupOwner.fiber.parent }],
  })
  assert.throws(
    () => verifyRootRuntimeOwner(dupCtx, dupOwner),
    /expected exactly one live root-owned pi-tui-host-runtime-owner fiber in registry, found 2/u,
  )
})
