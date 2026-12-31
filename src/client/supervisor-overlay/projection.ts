/**
 * Read-only first-party projection calculator for the managed supervisor
 * overlay authority. It reuses the official installed `@deepseek-ai/dsh-app-boot`
 * resolver/parser/composer dynamically without any static repository or
 * package import, performs zero writes and proves the final tree with the
 * official composer.
 *
 * @module @xmoon76/dsh-pi-tui/client/supervisor-overlay/projection
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import {
  formatManagedOverlayFilename,
  hasManagedOverlayNamespace,
  inspectManagedSupervisorOverlayFile,
  serializeCanonicalManagedOverlay,
  sha256Hex,
  SUPERVISOR_OVERLAY_SCHEMA_VERSION,
  type ManagedSupervisorOverlayEntry,
} from './schema.ts'

export const FIRST_PARTY_BASE_BUNDLE = '@deepseek-ai/dsh-base'
export const FIRST_PARTY_PITUI_BUNDLE = '@xmoon76/dsh-pi-tui'
export const CUA_RETIRED_BUNDLE = '@deepseek-ai/dsh-cua-bundle'
export const LINK_PROJECTION_DIR = '.dsh-module-fallback'
export const STARTUP_ROW_IDS = new Set(['tui-startup', 'pi-tui-daemon-launcher'])
export const EXPECTED_STARTUP_NAMES: Readonly<Record<string, string>> = {
  'tui-startup': '@xmoon76/dsh-pi-tui/startup',
  'pi-tui-daemon-launcher': '@xmoon76/dsh-pi-tui/daemon-launcher',
}
const OFFICIAL_CUA_SETTINGS_ID = 'ui-cua'
const OFFICIAL_CUA_SETTINGS_NAME = '@deepseek-ai/dsh-cua'
const OFFICIAL_CUA_RUNTIME_ID = 'cua-runtime'
const OFFICIAL_CUA_RUNTIME_NAME = '@deepseek-ai/dsh-cua/runtime-group'

type LooseRecord = Record<string, unknown>

export type SupervisorOverlayProjectionIneligibleReason =
  | 'official-api-unavailable'
  | 'unsupported-platform'
  | 'invalid-package'
  | 'invalid-profile'
  | 'profile-migration-required'
  | 'bundle-incompatible'
  | 'pitui-root-mismatch'
  | 'baseline-invalid'
  | 'opaque-structure'
  | 'duplicate-row-id'
  | 'invalid-user-overlay'
  | 'startup-row-modified'
  | 'no-eligible-rows'
  | 'verification-failed'

export interface ComputeSupervisorOverlayProjectionInput {
  readonly installAnchor: string
  readonly dshHome: string
  readonly profileName: string
  readonly profileDir: string
  readonly pituiPackageRoot: string
  readonly userOverlayPaths: readonly string[]
  readonly platform?: NodeJS.Platform
}

export interface EligibleSupervisorOverlayProjection {
  readonly kind: 'eligible'
  readonly schemaVersion: typeof SUPERVISOR_OVERLAY_SCHEMA_VERSION
  readonly dshVersion: string
  readonly pituiVersion: string
  readonly filename: string
  readonly sha256: string
  readonly content: string
  readonly entries: readonly ManagedSupervisorOverlayEntry[]
  readonly retainedUnknownIds: readonly string[]
  readonly protectedUserTouchedIds: readonly string[]
}

export interface IneligibleSupervisorOverlayProjection {
  readonly kind: 'ineligible'
  readonly reason: SupervisorOverlayProjectionIneligibleReason
}

export type SupervisorOverlayProjection =
  | EligibleSupervisorOverlayProjection
  | IneligibleSupervisorOverlayProjection

export interface VerifyManagedSupervisorOverlayFileInput {
  readonly overlayPath: string
  readonly installAnchor: string
  readonly dshHome: string
  readonly profileName: string
  readonly profileDir: string
  readonly pituiPackageRoot: string
  readonly platform?: NodeJS.Platform
}

export type ManagedSupervisorOverlayVerificationFailureReason =
  | Extract<ReturnType<typeof inspectManagedSupervisorOverlayFile>, { readonly ok: false }>['reason']
  | 'projection-ineligible'
  | 'projection-mismatch'

export type ManagedSupervisorOverlayVerificationResult =
  | {
      readonly ok: true
      readonly path: string
      readonly sha256: string
      readonly dshVersion: string
      readonly pituiVersion: string
      readonly entries: readonly ManagedSupervisorOverlayEntry[]
    }
  | {
      readonly ok: false
      readonly looksManaged: boolean
      readonly reason: ManagedSupervisorOverlayVerificationFailureReason
      readonly detail?: string
    }

interface OfficialAppBootReadOnly {
  readProfileManifest(binName: string, dir: string): unknown
  resolveProfileDir(name: string, home?: string): string
  resolveBundleDir(binName: string, packageName: string, installAnchor: string, profileDir: string): string
  bundlePatchPaths(packageDir: string, bundle: unknown): string[]
  loadOverlayPatches(binName: string, file: string): unknown[]
  loadOptionalPatches(binName: string, file: string): unknown[] | undefined
  composeEntries(layers: readonly (readonly unknown[])[], warn?: (message: string) => void): unknown[]
  PROFILE_PATCH_FILENAME: string
  readProfileVersionExemptions(profileDir: string): Record<string, readonly string[]>
  evaluatePluginCompatibility(
    manifest: object,
    exemptions?: Readonly<Record<string, readonly string[]>>,
    runtimeVersion?: string,
  ): { readonly exempted?: boolean } | undefined
  assertBundlePlatform(platforms: unknown, platform: string): void
}

interface OfficialBundlesReadOnly {
  readonly RETIRED_BUNDLES: ReadonlySet<string>
  readonly INSTALLATION_OWNED_PROFILE_TUPLES: Readonly<Record<string, readonly string[]>>
}

interface LoadedOfficialApi {
  readonly ok: true
  readonly dshVersion: string
  readonly appBoot: OfficialAppBootReadOnly
  readonly officialBundles: OfficialBundlesReadOnly
  readonly opaqueCarrierRoots: readonly string[]
  readonly officialProvisionedById: ReadonlyMap<string, LooseRecord>
}

interface UnavailableOfficialApi {
  readonly ok: false
  readonly reason: 'official-api-unavailable'
}

const DIAGNOSTIC_BIN = 'dsh-pi-tui'
const VERSION_TOKEN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u
const INCLUDE_PACKAGE = '@deepseek-ai/cordis-plugin-include'
const GROUP_PACKAGE = '@deepseek-ai/cordis-plugin-group'
const INCLUDE_PACKAGE_LOWER = INCLUDE_PACKAGE.toLowerCase()
const GROUP_PACKAGE_LOWER = GROUP_PACKAGE.toLowerCase()
const BUILTIN_OPAQUE_NAMES = new Set(['cordis:include', 'cordis:group'])

function isLooseRecord(value: unknown): value is LooseRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function versionTokenAdmitted(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && VERSION_TOKEN.test(value)
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function specifierPath(specifier: string): string | undefined {
  if (specifier.toLowerCase().startsWith('file:')) {
    try {
      return fileURLToPath(specifier)
    } catch {
      try {
        return decodeURIComponent(new URL(specifier).pathname)
      } catch {
        return undefined
      }
    }
  }
  if (specifier.startsWith('/') || specifier.startsWith('./') || specifier.startsWith('../') || /^[A-Za-z]:[\\/]/u.test(specifier)) {
    return specifier
  }
  return undefined
}

function pathNamesPackage(candidate: string, packageNameLower: string): boolean {
  const normalized = candidate.replace(/\\/gu, '/').toLowerCase()
  return normalized === packageNameLower
    || normalized.startsWith(`${packageNameLower}/`)
    || normalized.includes(`/${packageNameLower}/`)
    || normalized.endsWith(`/${packageNameLower}`)
}

function pathWithinRoot(candidate: string, root: string): boolean {
  const normalizedCandidate = candidate.replace(/\\/gu, '/').toLowerCase().replace(/\/+$/u, '')
  const normalizedRoot = root.replace(/\\/gu, '/').toLowerCase().replace(/\/+$/u, '')
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}/`)
}

function sameOfficialCuaGroupRow(actual: LooseRecord, baseline: LooseRecord): boolean {
  if (actual.id !== baseline.id || actual.name !== baseline.name
    || actual.group !== true || baseline.group !== true) return false
  const keys = new Set([...Object.keys(actual), ...Object.keys(baseline)])
  for (const key of keys) {
    if (key === 'disabled') continue
    const inActual = Object.hasOwn(actual, key)
    if (inActual !== Object.hasOwn(baseline, key)) return false
    if (inActual && !isDeepStrictEqual(actual[key], baseline[key])) return false
  }
  return true
}

function isOfficialProvisionedGroupRow(
  value: LooseRecord,
  officialProvisionedById: ReadonlyMap<string, LooseRecord>,
): boolean {
  if (value.id !== OFFICIAL_CUA_RUNTIME_ID || value.name !== OFFICIAL_CUA_RUNTIME_NAME || value.group !== true) {
    return false
  }
  const baseline = officialProvisionedById.get(OFFICIAL_CUA_RUNTIME_ID)
  return baseline !== undefined
    && baseline.id === OFFICIAL_CUA_RUNTIME_ID
    && baseline.name === OFFICIAL_CUA_RUNTIME_NAME
    && baseline.group === true
    && Array.isArray(baseline.config)
    && sameOfficialCuaGroupRow(value, baseline)
}

function isOpaqueCarrierRow(
  value: LooseRecord,
  opaqueCarrierRoots: readonly string[],
  officialProvisionedById: ReadonlyMap<string, LooseRecord>,
): boolean {
  const rowName = value.name
  if (value.id === OFFICIAL_CUA_RUNTIME_ID
    || rowName === OFFICIAL_CUA_RUNTIME_NAME
    || value.group === true) {
    return !isOfficialProvisionedGroupRow(value, officialProvisionedById)
  }
  if (typeof rowName !== 'string') return false
  if (BUILTIN_OPAQUE_NAMES.has(rowName.toLowerCase())) return true
  if (pathNamesPackage(rowName, INCLUDE_PACKAGE_LOWER) || pathNamesPackage(rowName, GROUP_PACKAGE_LOWER)) return true
  const targetPath = specifierPath(rowName)
  if (targetPath === undefined) return false
  if (pathNamesPackage(targetPath, INCLUDE_PACKAGE_LOWER) || pathNamesPackage(targetPath, GROUP_PACKAGE_LOWER)) return true
  let resolved = targetPath
  try {
    resolved = realpathSync(targetPath)
  } catch {
    // A path that does not resolve is judged by its lexical value above.
  }
  if (pathNamesPackage(resolved, INCLUDE_PACKAGE_LOWER) || pathNamesPackage(resolved, GROUP_PACKAGE_LOWER)) return true
  for (const root of opaqueCarrierRoots) {
    if (pathWithinRoot(resolved, root) || pathWithinRoot(targetPath, root)) return true
  }
  return false
}

function resolveOpaqueCarrierRoot(appBootRequire: NodeRequire, packageName: string): string | undefined {
  try {
    return realpathSync(dirname(appBootRequire.resolve(`${packageName}/package.json`)))
  } catch {
    // Fall back to the resolved entry file's enclosing package directory.
  }
  try {
    let dir = dirname(realpathSync(appBootRequire.resolve(packageName)))
    for (let depth = 0; depth < 8; depth += 1) {
      try {
        const manifest: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        if (isLooseRecord(manifest) && manifest.name === packageName) return dir
      } catch {
        // Keep walking to the package boundary.
      }
      const parent = dirname(dir)
      if (parent === dir) return undefined
      dir = parent
    }
  } catch {
    return undefined
  }
  return undefined
}

function readInstalledDshVersion(installAnchor: string): string | undefined {
  try {
    const manifest: unknown = JSON.parse(readFileSync(realpathSync(installAnchor), 'utf8'))
    if (!isLooseRecord(manifest)) return undefined
    if (manifest.name !== '@deepseek-ai/dsh' || !versionTokenAdmitted(manifest.version)) return undefined
    return manifest.version
  } catch {
    return undefined
  }
}

function readPituiVersion(packageRoot: string): string | undefined {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
    if (!isLooseRecord(manifest)) return undefined
    if (manifest.name !== FIRST_PARTY_PITUI_BUNDLE || !versionTokenAdmitted(manifest.version)) return undefined
    return manifest.version
  } catch {
    return undefined
  }
}

function loadOfficialReadOnlyAppBoot(installAnchor: string): LoadedOfficialApi | UnavailableOfficialApi {
  try {
    const realAnchor = realpathSync(installAnchor)
    const manifest: unknown = JSON.parse(readFileSync(realAnchor, 'utf8'))
    if (!isLooseRecord(manifest) || manifest.name !== '@deepseek-ai/dsh' || !versionTokenAdmitted(manifest.version)) {
      return { ok: false, reason: 'official-api-unavailable' }
    }
    const reqAnchor = createRequire(realAnchor)
    const appBootPkgPath = realpathSync(reqAnchor.resolve('@deepseek-ai/dsh-app-boot/package.json'))
    const appBootModule: unknown = reqAnchor('@deepseek-ai/dsh-app-boot')
    const appBootRequire = createRequire(appBootPkgPath)
    const officialBundlesModule: unknown = appBootRequire('@deepseek-ai/dsh-official-bundles')
    if (!isLooseRecord(appBootModule) || !isLooseRecord(officialBundlesModule)) {
      return { ok: false, reason: 'official-api-unavailable' }
    }
    const functionExports = [
      'readProfileManifest',
      'resolveProfileDir',
      'resolveBundleDir',
      'bundlePatchPaths',
      'loadOverlayPatches',
      'loadOptionalPatches',
      'composeEntries',
      'readProfileVersionExemptions',
      'evaluatePluginCompatibility',
      'assertBundlePlatform',
    ] as const
    for (const key of functionExports) {
      if (typeof appBootModule[key] !== 'function') return { ok: false, reason: 'official-api-unavailable' }
    }
    if (typeof appBootModule.PROFILE_PATCH_FILENAME !== 'string' || appBootModule.PROFILE_PATCH_FILENAME === '') {
      return { ok: false, reason: 'official-api-unavailable' }
    }
    if (!(officialBundlesModule.RETIRED_BUNDLES instanceof Set)
      || !isLooseRecord(officialBundlesModule.INSTALLATION_OWNED_PROFILE_TUPLES)) {
      return { ok: false, reason: 'official-api-unavailable' }
    }
    const appBoot = appBootModule as unknown as OfficialAppBootReadOnly
    const officialProvisionedById = new Map<string, LooseRecord>()
    let cuaPatchPath: string | undefined
    try {
      cuaPatchPath = reqAnchor.resolve('@deepseek-ai/dsh-web-app/cua.patch.yml')
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'MODULE_NOT_FOUND') throw error
    }
    if (cuaPatchPath !== undefined && existsSync(cuaPatchPath)) {
      const loadedCuaPatches = appBoot.loadOverlayPatches(DIAGNOSTIC_BIN, cuaPatchPath)
      if (!Array.isArray(loadedCuaPatches)) throw new Error('official Computer Use patch list is invalid')
      const cuaWarnings: string[] = []
      const cuaRows = appBoot.composeEntries([loadedCuaPatches], message => cuaWarnings.push(message))
      if (cuaWarnings.length > 0) throw new Error('official Computer Use patches produced warnings')
      const uiCuaRows = cuaRows.filter(row => isLooseRecord(row) && row.id === OFFICIAL_CUA_SETTINGS_ID)
      const cuaRuntimeRows = cuaRows.filter(row => isLooseRecord(row) && row.id === OFFICIAL_CUA_RUNTIME_ID)
      const uiCua = uiCuaRows.length === 1 ? uiCuaRows[0] : undefined
      const cuaRuntime = cuaRuntimeRows.length === 1 ? cuaRuntimeRows[0] : undefined
      if (!isLooseRecord(uiCua) || uiCua.name !== OFFICIAL_CUA_SETTINGS_NAME || uiCua.group === true
        || !isLooseRecord(cuaRuntime) || cuaRuntime.name !== OFFICIAL_CUA_RUNTIME_NAME
        || cuaRuntime.group !== true || !Array.isArray(cuaRuntime.config)) {
        throw new Error('official Computer Use patch declarations are invalid')
      }
      officialProvisionedById.set(OFFICIAL_CUA_SETTINGS_ID, uiCua)
      officialProvisionedById.set(OFFICIAL_CUA_RUNTIME_ID, cuaRuntime)
    }
    const opaqueCarrierRoots: string[] = []
    for (const packageName of [INCLUDE_PACKAGE, GROUP_PACKAGE]) {
      const root = resolveOpaqueCarrierRoot(appBootRequire, packageName)
      if (root !== undefined) opaqueCarrierRoots.push(root)
    }
    return {
      ok: true,
      dshVersion: manifest.version,
      appBoot,
      officialBundles: officialBundlesModule as unknown as OfficialBundlesReadOnly,
      opaqueCarrierRoots,
      officialProvisionedById,
    }
  } catch {
    return { ok: false, reason: 'official-api-unavailable' }
  }
}

interface InspectedRows {
  readonly rows: readonly LooseRecord[]
  readonly byId: Map<string, LooseRecord>
}

function inspectComposedRows(
  entries: unknown,
  baselineById?: ReadonlyMap<string, LooseRecord>,
  opaqueCarrierRoots: readonly string[] = [],
  officialProvisionedById: ReadonlyMap<string, LooseRecord> = new Map(),
): { readonly ok: true; readonly value: InspectedRows } | { readonly ok: false; readonly reason: SupervisorOverlayProjectionIneligibleReason } {
  if (!Array.isArray(entries)) return { ok: false, reason: 'opaque-structure' }
  const rows: LooseRecord[] = []
  const byId = new Map<string, LooseRecord>()
  for (const entry of entries) {
    if (!isLooseRecord(entry)) return { ok: false, reason: 'opaque-structure' }
    if (typeof entry.id !== 'string' || entry.id === '' || typeof entry.name !== 'string' || entry.name === '') {
      return { ok: false, reason: 'opaque-structure' }
    }
    if (isOpaqueCarrierRow(entry, opaqueCarrierRoots, officialProvisionedById)) {
      return { ok: false, reason: 'opaque-structure' }
    }
    const id = entry.id
    if (byId.has(id)) {
      return { ok: false, reason: STARTUP_ROW_IDS.has(id) ? 'startup-row-modified' : 'duplicate-row-id' }
    }
    byId.set(id, entry)
    rows.push(entry)
  }
  if (baselineById !== undefined) {
    for (const id of STARTUP_ROW_IDS) {
      const row = byId.get(id)
      const baselineRow = baselineById.get(id)
      if (row === undefined || baselineRow === undefined || !isDeepStrictEqual(row, baselineRow)) {
        return { ok: false, reason: 'startup-row-modified' }
      }
    }
  }
  return { ok: true, value: { rows, byId } }
}

function inspectBaselineRows(
  entries: unknown,
  opaqueCarrierRoots: readonly string[],
  officialProvisionedById: ReadonlyMap<string, LooseRecord>,
): InspectedRows | undefined {
  const inspected = inspectComposedRows(entries, undefined, opaqueCarrierRoots, officialProvisionedById)
  if (!inspected.ok) return undefined
  const { rows, byId } = inspected.value
  if (rows.length === 0) return undefined
  for (const id of STARTUP_ROW_IDS) {
    const row = byId.get(id)
    if (row === undefined || row.name !== EXPECTED_STARTUP_NAMES[id]) return undefined
  }
  return inspected.value
}

function validateRawPatches(
  patches: readonly LooseRecord[],
  baselineById: ReadonlyMap<string, LooseRecord>,
  checkDuplicates: boolean,
  opaqueCarrierRoots: readonly string[],
  officialProvisionedById: ReadonlyMap<string, LooseRecord>,
): SupervisorOverlayProjectionIneligibleReason | undefined {
  const insertedIds = new Set<string>()
  for (const patch of patches) {
    if (!isLooseRecord(patch)) return 'opaque-structure'
    if (patch.group === true) return 'opaque-structure'
    if (typeof patch.id === 'string' && patch.id !== '' && STARTUP_ROW_IDS.has(patch.id)) {
      if (typeof patch.name === 'string' && patch.name !== EXPECTED_STARTUP_NAMES[patch.id]) return 'startup-row-modified'
      const baselineRow = baselineById.get(patch.id)
      if (baselineRow === undefined) return 'startup-row-modified'
    }
    if (!Object.hasOwn(patch, 'insert') || patch.insert === undefined) continue
    if (!Array.isArray(patch.insert)) return 'opaque-structure'
    for (const inserted of patch.insert) {
      if (!isLooseRecord(inserted)) return 'opaque-structure'
      if (isOpaqueCarrierRow(inserted, opaqueCarrierRoots, officialProvisionedById)) return 'opaque-structure'
      if (typeof inserted.id !== 'string' || inserted.id === '') return 'opaque-structure'
      if (checkDuplicates) {
        if (insertedIds.has(inserted.id)) return 'opaque-structure'
        insertedIds.add(inserted.id)
      }
    }
  }
  return undefined
}

function sameFirstPartyRowStructure(actual: LooseRecord, baseline: LooseRecord): boolean {
  if (actual.group === true || baseline.group === true) {
    return actual.group === true
      && baseline.group === true
      && actual.id === OFFICIAL_CUA_RUNTIME_ID
      && baseline.id === OFFICIAL_CUA_RUNTIME_ID
      && actual.name === OFFICIAL_CUA_RUNTIME_NAME
      && baseline.name === OFFICIAL_CUA_RUNTIME_NAME
      && sameOfficialCuaGroupRow(actual, baseline)
  }
  if (actual.id !== baseline.id || actual.name !== baseline.name) return false
  const keys = new Set([...Object.keys(actual), ...Object.keys(baseline)])
  for (const key of keys) {
    if (key === 'config' || key === 'disabled') continue
    const inActual = Object.hasOwn(actual, key)
    if (inActual !== Object.hasOwn(baseline, key)) return false
    if (inActual && !isDeepStrictEqual(actual[key], baseline[key])) return false
  }
  return true
}

function checkProfileIdentity(
  appBoot: OfficialAppBootReadOnly,
  profileName: string,
  dshHome: string,
  profileDir: string,
): boolean {
  try {
    if (realpathSync(appBoot.resolveProfileDir(profileName, dshHome)) !== realpathSync(profileDir)) return false
    const manifestPath = join(profileDir, 'package.json')
    if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) return false
    return true
  } catch {
    return false
  }
}

/**
 * Compute the unique first-party managed overlay projection for one official
 * Profile. Read-only: it never mutates profile, home or installation files and
 * never calls a profile migration/init API.
 */
export function computeSupervisorOverlayProjection(
  input: ComputeSupervisorOverlayProjectionInput,
): SupervisorOverlayProjection {
  const platform = input.platform ?? process.platform
  if (platform !== 'linux' && platform !== 'darwin') return { kind: 'ineligible', reason: 'unsupported-platform' }
  const official = loadOfficialReadOnlyAppBoot(input.installAnchor)
  if (!official.ok) return { kind: 'ineligible', reason: official.reason }
  const { appBoot, officialBundles, opaqueCarrierRoots, officialProvisionedById } = official
  const dshVersion = official.dshVersion
  const pituiVersion = readPituiVersion(input.pituiPackageRoot)
  if (pituiVersion === undefined) return { kind: 'ineligible', reason: 'invalid-package' }

  if (!checkProfileIdentity(appBoot, input.profileName, input.dshHome, input.profileDir)) {
    return { kind: 'ineligible', reason: 'invalid-profile' }
  }
  let manifest: unknown
  try {
    manifest = appBoot.readProfileManifest(DIAGNOSTIC_BIN, input.profileDir)
  } catch {
    return { kind: 'ineligible', reason: 'invalid-profile' }
  }
  if (!isLooseRecord(manifest)) return { kind: 'ineligible', reason: 'invalid-profile' }
  const dshSection = isLooseRecord(manifest.dsh) ? manifest.dsh : undefined
  const profileSection = dshSection !== undefined && isLooseRecord(dshSection.profile) ? dshSection.profile : undefined
  const rawBundles = profileSection?.bundles
  const dependencies = isLooseRecord(manifest.dependencies) ? manifest.dependencies : undefined

  if (existsSync(join(input.profileDir, LINK_PROJECTION_DIR))) {
    return { kind: 'ineligible', reason: 'profile-migration-required' }
  }
  if (Array.isArray(rawBundles)
    && Object.hasOwn(officialBundles.INSTALLATION_OWNED_PROFILE_TUPLES, input.profileName)) {
    const tuple = officialBundles.INSTALLATION_OWNED_PROFILE_TUPLES[input.profileName]
    if (Array.isArray(tuple) && tuple.length === rawBundles.length
      && tuple.every((value, index) => value === rawBundles[index])) {
      return { kind: 'ineligible', reason: 'profile-migration-required' }
    }
  }
  if (Array.isArray(rawBundles)
    && rawBundles.some(value => typeof value === 'string' && officialBundles.RETIRED_BUNDLES.has(value))) {
    return { kind: 'ineligible', reason: 'profile-migration-required' }
  }
  if ((Array.isArray(rawBundles) && rawBundles.includes(CUA_RETIRED_BUNDLE))
    || (dependencies !== undefined && Object.hasOwn(dependencies, CUA_RETIRED_BUNDLE))) {
    return { kind: 'ineligible', reason: 'profile-migration-required' }
  }

  if (!Array.isArray(rawBundles) || rawBundles.length === 0
    || rawBundles.some(value => typeof value !== 'string' || value === '')) {
    return { kind: 'ineligible', reason: 'invalid-profile' }
  }
  const bundles = rawBundles as string[]
  if (new Set(bundles).size !== bundles.length) return { kind: 'ineligible', reason: 'invalid-profile' }
  const baseIndex = bundles.indexOf(FIRST_PARTY_BASE_BUNDLE)
  const pituiIndex = bundles.indexOf(FIRST_PARTY_PITUI_BUNDLE)
  if (baseIndex < 0 || pituiIndex < 0 || baseIndex >= pituiIndex) {
    return { kind: 'ineligible', reason: 'invalid-profile' }
  }

  let realAnchor: string
  let realPituiRoot: string
  try {
    realAnchor = realpathSync(input.installAnchor)
    realPituiRoot = realpathSync(input.pituiPackageRoot)
  } catch {
    return { kind: 'ineligible', reason: 'invalid-package' }
  }

  let exemptions: Record<string, readonly string[]>
  try {
    exemptions = appBoot.readProfileVersionExemptions(input.profileDir)
  } catch {
    return { kind: 'ineligible', reason: 'invalid-profile' }
  }

  interface BundleLayer {
    readonly packageName: string
    readonly patches: readonly LooseRecord[]
  }
  const bundleLayers: BundleLayer[] = []
  let baseLayer: BundleLayer | undefined
  let pituiLayer: BundleLayer | undefined
  for (const packageName of bundles) {
    try {
      const bundleDir = appBoot.resolveBundleDir(DIAGNOSTIC_BIN, packageName, realAnchor, input.profileDir)
      if (packageName === FIRST_PARTY_PITUI_BUNDLE) {
        let sameRoot = false
        try {
          sameRoot = realpathSync(bundleDir) === realPituiRoot
        } catch {
          sameRoot = false
        }
        if (!sameRoot) return { kind: 'ineligible', reason: 'pitui-root-mismatch' }
      }
      const bundleManifest = appBoot.readProfileManifest(DIAGNOSTIC_BIN, bundleDir)
      if (!isLooseRecord(bundleManifest)) return { kind: 'ineligible', reason: 'bundle-incompatible' }
      const dshBundleSection = isLooseRecord(bundleManifest.dsh) ? bundleManifest.dsh : undefined
      const bundle = dshBundleSection !== undefined && isLooseRecord(dshBundleSection.bundle)
        ? dshBundleSection.bundle
        : undefined
      if (bundle === undefined) return { kind: 'ineligible', reason: 'bundle-incompatible' }
      try {
        appBoot.assertBundlePlatform(bundle.platforms, platform)
      } catch {
        return { kind: 'ineligible', reason: 'bundle-incompatible' }
      }
      let issue: { readonly exempted?: boolean } | undefined
      try {
        issue = appBoot.evaluatePluginCompatibility(bundleManifest, exemptions, dshVersion)
      } catch {
        return { kind: 'ineligible', reason: 'bundle-incompatible' }
      }
      if (issue !== undefined && issue.exempted !== true) {
        return { kind: 'ineligible', reason: 'bundle-incompatible' }
      }
      const patchPaths = appBoot.bundlePatchPaths(bundleDir, bundle)
      if (!Array.isArray(patchPaths) || patchPaths.some(path => typeof path !== 'string')) {
        return { kind: 'ineligible', reason: 'bundle-incompatible' }
      }
      const patches: LooseRecord[] = []
      for (const patchPath of patchPaths) {
        const loaded = appBoot.loadOverlayPatches(DIAGNOSTIC_BIN, patchPath)
        if (!Array.isArray(loaded)) return { kind: 'ineligible', reason: 'bundle-incompatible' }
        for (const patch of loaded) {
          if (!isLooseRecord(patch)) return { kind: 'ineligible', reason: 'opaque-structure' }
          patches.push(patch)
        }
      }
      const layer: BundleLayer = { packageName, patches }
      bundleLayers.push(layer)
      if (packageName === FIRST_PARTY_BASE_BUNDLE) baseLayer = layer
      if (packageName === FIRST_PARTY_PITUI_BUNDLE) pituiLayer = layer
    } catch {
      return { kind: 'ineligible', reason: 'bundle-incompatible' }
    }
  }
  if (baseLayer === undefined || pituiLayer === undefined) return { kind: 'ineligible', reason: 'baseline-invalid' }

  const baselineWarnings: string[] = []
  let baselineRaw: unknown[]
  try {
    baselineRaw = appBoot.composeEntries([baseLayer.patches, pituiLayer.patches], message => baselineWarnings.push(message))
  } catch {
    return { kind: 'ineligible', reason: 'baseline-invalid' }
  }
  if (baselineWarnings.length > 0) return { kind: 'ineligible', reason: 'baseline-invalid' }
  const baseline = inspectBaselineRows(baselineRaw, opaqueCarrierRoots, officialProvisionedById)
  if (baseline === undefined) return { kind: 'ineligible', reason: 'baseline-invalid' }

  let profilePatches: LooseRecord[]
  let homePatches: LooseRecord[]
  try {
    const loaded = appBoot.loadOptionalPatches(DIAGNOSTIC_BIN, join(input.profileDir, appBoot.PROFILE_PATCH_FILENAME)) ?? []
    if (!Array.isArray(loaded)) return { kind: 'ineligible', reason: 'invalid-profile' }
    profilePatches = []
    for (const patch of loaded) {
      if (!isLooseRecord(patch)) return { kind: 'ineligible', reason: 'invalid-profile' }
      profilePatches.push(patch)
    }
  } catch {
    return { kind: 'ineligible', reason: 'invalid-profile' }
  }
  try {
    const loaded = appBoot.loadOptionalPatches(DIAGNOSTIC_BIN, join(input.dshHome, appBoot.PROFILE_PATCH_FILENAME)) ?? []
    if (!Array.isArray(loaded)) return { kind: 'ineligible', reason: 'invalid-profile' }
    homePatches = []
    for (const patch of loaded) {
      if (!isLooseRecord(patch)) return { kind: 'ineligible', reason: 'invalid-profile' }
      homePatches.push(patch)
    }
  } catch {
    return { kind: 'ineligible', reason: 'invalid-profile' }
  }
  const userOverlayLayers: LooseRecord[][] = []
  for (const overlayPath of input.userOverlayPaths) {
    try {
      const loaded = appBoot.loadOverlayPatches(DIAGNOSTIC_BIN, overlayPath)
      if (!Array.isArray(loaded)) return { kind: 'ineligible', reason: 'invalid-user-overlay' }
      const layer: LooseRecord[] = []
      for (const patch of loaded) {
        if (!isLooseRecord(patch)) return { kind: 'ineligible', reason: 'invalid-user-overlay' }
        layer.push(patch)
      }
      userOverlayLayers.push(layer)
    } catch {
      return { kind: 'ineligible', reason: 'invalid-user-overlay' }
    }
  }

  const allBundleLayers = bundleLayers.map(layer => layer.patches)
  const nonUserRawPatches: LooseRecord[] = [...allBundleLayers.flat(), ...profilePatches, ...homePatches]
  const rawReason = validateRawPatches(nonUserRawPatches, baseline.byId, true, opaqueCarrierRoots, officialProvisionedById)
  if (rawReason !== undefined) return { kind: 'ineligible', reason: rawReason }
  const userRawReason = validateRawPatches(userOverlayLayers.flat(), baseline.byId, false, opaqueCarrierRoots, new Map())
  if (userRawReason !== undefined) return { kind: 'ineligible', reason: userRawReason }

  const preUserWarnings: string[] = []
  let preUserRaw: unknown[]
  try {
    preUserRaw = appBoot.composeEntries([...allBundleLayers, profilePatches, homePatches], message => preUserWarnings.push(message))
  } catch {
    return { kind: 'ineligible', reason: 'invalid-profile' }
  }
  const preUser = inspectComposedRows(preUserRaw, baseline.byId, opaqueCarrierRoots, officialProvisionedById)
  if (!preUser.ok) return { kind: 'ineligible', reason: preUser.reason }
  const knownIds = new Set<string>([...baseline.byId.keys(), ...preUser.value.byId.keys()])
  const protectedUserTouchedIds = new Set<string>()
  for (const layer of userOverlayLayers) {
    for (const patch of layer) {
      if (!isLooseRecord(patch)) return { kind: 'ineligible', reason: 'opaque-structure' }
      if (patch.group === true) return { kind: 'ineligible', reason: 'opaque-structure' }
      const patchId = patch.id
      const hasId = typeof patchId === 'string' && patchId !== ''
      const hasInsert = Object.hasOwn(patch, 'insert') && patch.insert !== undefined
      if (!hasId && !hasInsert) return { kind: 'ineligible', reason: 'invalid-user-overlay' }
      if (hasId) {
        protectedUserTouchedIds.add(patchId)
        if (preUser.value.byId.get(patchId)?.group === true) {
          return { kind: 'ineligible', reason: 'opaque-structure' }
        }
      }
      if (hasInsert) {
        if (!Array.isArray(patch.insert)) return { kind: 'ineligible', reason: 'opaque-structure' }
        for (const inserted of patch.insert) {
          if (!isLooseRecord(inserted)) return { kind: 'ineligible', reason: 'opaque-structure' }
          const insertedId = inserted.id
          if (typeof insertedId !== 'string' || insertedId === '') {
            return { kind: 'ineligible', reason: 'opaque-structure' }
          }
          if (knownIds.has(insertedId)) return { kind: 'ineligible', reason: 'duplicate-row-id' }
          knownIds.add(insertedId)
          protectedUserTouchedIds.add(insertedId)
        }
      }
    }
  }
  for (const id of protectedUserTouchedIds) {
    if (STARTUP_ROW_IDS.has(id)) return { kind: 'ineligible', reason: 'startup-row-modified' }
  }

  const actualWarnings: string[] = []
  let actualRaw: unknown[]
  try {
    actualRaw = appBoot.composeEntries(
      [...allBundleLayers, profilePatches, homePatches, ...userOverlayLayers],
      message => actualWarnings.push(message),
    )
  } catch {
    return { kind: 'ineligible', reason: 'invalid-user-overlay' }
  }
  const actual = inspectComposedRows(actualRaw, baseline.byId, opaqueCarrierRoots, officialProvisionedById)
  if (!actual.ok) return { kind: 'ineligible', reason: actual.reason }

  const disableEntries: ManagedSupervisorOverlayEntry[] = []
  const retainedUnknownIds: string[] = []
  for (const row of preUser.value.rows) {
    const id = row.id as string
    if (STARTUP_ROW_IDS.has(id)) continue
    if (protectedUserTouchedIds.has(id)) continue
    const baselineRow = baseline.byId.get(id) ?? officialProvisionedById.get(id)
    if (baselineRow !== undefined && sameFirstPartyRowStructure(row, baselineRow)) {
      disableEntries.push({ id, name: row.name as string, disabled: true })
    } else {
      retainedUnknownIds.push(id)
    }
  }
  if (disableEntries.length === 0) return { kind: 'ineligible', reason: 'no-eligible-rows' }
  disableEntries.sort((left, right) => compareIds(left.id, right.id))
  let content: string
  try {
    content = serializeCanonicalManagedOverlay(disableEntries)
  } catch {
    return { kind: 'ineligible', reason: 'verification-failed' }
  }
  const sha256 = sha256Hex(content)
  const filename = formatManagedOverlayFilename(dshVersion, pituiVersion, sha256)

  const projectedWarnings: string[] = []
  let projectedRaw: unknown[]
  try {
    projectedRaw = appBoot.composeEntries(
      [...allBundleLayers, profilePatches, homePatches, disableEntries, ...userOverlayLayers],
      message => projectedWarnings.push(message),
    )
  } catch {
    return { kind: 'ineligible', reason: 'verification-failed' }
  }
  if (projectedWarnings.length !== actualWarnings.length
    || projectedWarnings.some((warning, index) => warning !== actualWarnings[index])) {
    return { kind: 'ineligible', reason: 'verification-failed' }
  }
  const projected = inspectComposedRows(projectedRaw, baseline.byId, opaqueCarrierRoots, officialProvisionedById)
  if (!projected.ok) return { kind: 'ineligible', reason: 'verification-failed' }
  if (projected.value.rows.length !== actual.value.rows.length) {
    return { kind: 'ineligible', reason: 'verification-failed' }
  }
  const disableIdSet = new Set(disableEntries.map(entry => entry.id))
  for (const row of projected.value.rows) {
    const id = row.id as string
    if (disableIdSet.has(id)) {
      const baselineRow = baseline.byId.get(id) ?? officialProvisionedById.get(id)
      if (row.disabled !== true || baselineRow === undefined || !sameFirstPartyRowStructure(row, baselineRow)) {
        return { kind: 'ineligible', reason: 'verification-failed' }
      }
    } else {
      const actualRow = actual.value.byId.get(id)
      if (actualRow === undefined || !isDeepStrictEqual(row, actualRow)) {
        return { kind: 'ineligible', reason: 'verification-failed' }
      }
    }
  }

  retainedUnknownIds.sort(compareIds)
  const protectedSorted = [...protectedUserTouchedIds].sort(compareIds)
  return {
    kind: 'eligible',
    schemaVersion: SUPERVISOR_OVERLAY_SCHEMA_VERSION,
    dshVersion,
    pituiVersion,
    filename,
    sha256,
    content,
    entries: disableEntries,
    retainedUnknownIds,
    protectedUserTouchedIds: protectedSorted,
  }
}

/**
 * Verify that one on-disk managed overlay is the unique allowed projection of
 * the current official Profile, without writing anything.
 */
export function verifyManagedSupervisorOverlayFile(
  input: VerifyManagedSupervisorOverlayFileInput,
): ManagedSupervisorOverlayVerificationResult {
  const dshVersion = readInstalledDshVersion(input.installAnchor)
  const pituiVersion = readPituiVersion(input.pituiPackageRoot)
  if (dshVersion === undefined || pituiVersion === undefined) {
    return {
      ok: false,
      looksManaged: hasManagedOverlayNamespace(input.overlayPath),
      reason: 'version-mismatch',
    }
  }
  const inspected = inspectManagedSupervisorOverlayFile(input.overlayPath, { dshVersion, pituiVersion })
  if (!inspected.ok) return inspected
  const projection = computeSupervisorOverlayProjection({
    installAnchor: input.installAnchor,
    dshHome: input.dshHome,
    profileName: input.profileName,
    profileDir: input.profileDir,
    pituiPackageRoot: input.pituiPackageRoot,
    userOverlayPaths: [],
    ...(input.platform === undefined ? {} : { platform: input.platform }),
  })
  if (projection.kind !== 'eligible') {
    return { ok: false, looksManaged: true, reason: 'projection-ineligible', detail: projection.reason }
  }
  if (basename(inspected.path) !== projection.filename
    || inspected.sha256 !== projection.sha256
    || inspected.content !== projection.content) {
    return { ok: false, looksManaged: true, reason: 'projection-mismatch' }
  }
  return {
    ok: true,
    path: inspected.path,
    sha256: inspected.sha256,
    dshVersion,
    pituiVersion,
    entries: inspected.entries,
  }
}
