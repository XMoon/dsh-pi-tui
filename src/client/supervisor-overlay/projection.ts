/**
 * Read-only projection calculator for the managed supervisor overlay authority.
 * It dynamically reuses the official installed `@deepseek-ai/dsh-app-boot`
 * resolver/parser/composer, never writes, and disables every non-startup row
 * the user did not explicitly touch on the CLI.
 * @module @xmoon76/dsh-pi-tui/client/supervisor-overlay/projection
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import {
  inspectManagedSupervisorOverlayFile, managedOverlayFilename, serializeCanonicalManagedOverlay,
  SUPERVISOR_OVERLAY_SCHEMA_VERSION, type ManagedSupervisorOverlayEntry,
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

type LooseRecord = Record<string, unknown>

export type SupervisorOverlayProjectionIneligibleReason =
  | 'official-api-unavailable' | 'unsupported-platform' | 'invalid-package' | 'invalid-profile'
  | 'profile-migration-required' | 'pitui-root-mismatch' | 'opaque-structure' | 'duplicate-row-id'
  | 'invalid-user-overlay' | 'startup-row-modified' | 'no-eligible-rows'

export interface ComputeSupervisorOverlayProjectionInput {
  readonly installAnchor: string; readonly dshHome: string; readonly profileName: string; readonly profileDir: string
  readonly pituiPackageRoot: string; readonly userOverlayPaths: readonly string[]; readonly platform?: NodeJS.Platform
}

export interface EligibleSupervisorOverlayProjection {
  readonly kind: 'eligible'; readonly schemaVersion: typeof SUPERVISOR_OVERLAY_SCHEMA_VERSION
  readonly filename: string; readonly content: string; readonly entries: readonly ManagedSupervisorOverlayEntry[]
}

export interface IneligibleSupervisorOverlayProjection {
  readonly kind: 'ineligible'; readonly reason: SupervisorOverlayProjectionIneligibleReason
}

export type SupervisorOverlayProjection = EligibleSupervisorOverlayProjection | IneligibleSupervisorOverlayProjection

export interface VerifyManagedSupervisorOverlayFileInput {
  readonly overlayPath: string; readonly installAnchor: string; readonly dshHome: string; readonly profileName: string
  readonly profileDir: string; readonly pituiPackageRoot: string; readonly platform?: NodeJS.Platform
}

export type ManagedSupervisorOverlayVerificationFailureReason =
  | Extract<ReturnType<typeof inspectManagedSupervisorOverlayFile>, { readonly ok: false }>['reason']
  | 'projection-ineligible' | 'projection-mismatch'

export type ManagedSupervisorOverlayVerificationResult =
  | { readonly ok: true; readonly path: string; readonly entries: readonly ManagedSupervisorOverlayEntry[] }
  | {
    readonly ok: false; readonly looksManaged: boolean
    readonly reason: ManagedSupervisorOverlayVerificationFailureReason; readonly detail?: string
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
}

interface OfficialBundlesReadOnly {
  readonly RETIRED_BUNDLES: ReadonlySet<string>
  readonly INSTALLATION_OWNED_PROFILE_TUPLES: Readonly<Record<string, readonly string[]>>
}

interface OfficialApi { readonly appBoot: OfficialAppBootReadOnly; readonly officialBundles: OfficialBundlesReadOnly }

const DIAGNOSTIC_BIN = 'dsh-pi-tui'
const INCLUDE_NAMES = new Set(['cordis:include', '@deepseek-ai/cordis-plugin-include'])
const ineligible = (reason: SupervisorOverlayProjectionIneligibleReason): IneligibleSupervisorOverlayProjection => ({ kind: 'ineligible', reason })
const isLooseRecord = (value: unknown): value is LooseRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function isIncludeName(name: string): boolean {
  const lower = name.toLowerCase()
  return INCLUDE_NAMES.has(lower) || lower.startsWith('@deepseek-ai/cordis-plugin-include/')
}

function hasPituiPackageManifest(packageRoot: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
    return isLooseRecord(manifest) && manifest.name === FIRST_PARTY_PITUI_BUNDLE
  } catch {
    return false
  }
}

function loadOfficialReadOnlyAppBoot(installAnchor: string): OfficialApi | undefined {
  try {
    const realAnchor = realpathSync(installAnchor)
    const manifest: unknown = JSON.parse(readFileSync(realAnchor, 'utf8'))
    if (!isLooseRecord(manifest) || manifest.name !== '@deepseek-ai/dsh') return undefined
    const reqAnchor = createRequire(realAnchor)
    const appBootPkg = realpathSync(reqAnchor.resolve('@deepseek-ai/dsh-app-boot/package.json'))
    const appBoot: unknown = reqAnchor('@deepseek-ai/dsh-app-boot')
    const officialBundles: unknown = createRequire(appBootPkg)('@deepseek-ai/dsh-official-bundles')
    if (!isLooseRecord(appBoot) || !isLooseRecord(officialBundles)) return undefined
    const functions = [
      'readProfileManifest', 'resolveProfileDir', 'resolveBundleDir', 'bundlePatchPaths',
      'loadOverlayPatches', 'loadOptionalPatches', 'composeEntries',
    ] as const
    if (functions.some(key => typeof appBoot[key] !== 'function')) return undefined
    if (typeof appBoot.PROFILE_PATCH_FILENAME !== 'string' || appBoot.PROFILE_PATCH_FILENAME === '') return undefined
    if (!(officialBundles.RETIRED_BUNDLES instanceof Set)
      || !isLooseRecord(officialBundles.INSTALLATION_OWNED_PROFILE_TUPLES)) return undefined
    return {
      appBoot: appBoot as unknown as OfficialAppBootReadOnly,
      officialBundles: officialBundles as unknown as OfficialBundlesReadOnly,
    }
  } catch {
    return undefined
  }
}

/**
 * Compute the unique managed overlay projection for one official Profile.
 * Read-only: it never mutates profile, home or installation files and never
 * calls a profile migration/init API.
 */
export function computeSupervisorOverlayProjection(
  input: ComputeSupervisorOverlayProjectionInput,
): SupervisorOverlayProjection {
  const platform = input.platform ?? process.platform
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') return ineligible('unsupported-platform')
  const official = loadOfficialReadOnlyAppBoot(input.installAnchor)
  if (official === undefined) return ineligible('official-api-unavailable')
  const { appBoot, officialBundles } = official
  if (!hasPituiPackageManifest(input.pituiPackageRoot)) return ineligible('invalid-package')

  let realAnchor: string
  let realPituiRoot: string
  try {
    realAnchor = realpathSync(input.installAnchor)
    realPituiRoot = realpathSync(input.pituiPackageRoot)
  } catch {
    return ineligible('invalid-package')
  }

  let manifest: unknown
  try {
    if (realpathSync(appBoot.resolveProfileDir(input.profileName, input.dshHome)) !== realpathSync(input.profileDir)) {
      return ineligible('invalid-profile')
    }
    manifest = appBoot.readProfileManifest(DIAGNOSTIC_BIN, input.profileDir)
  } catch {
    return ineligible('invalid-profile')
  }
  if (!isLooseRecord(manifest)) return ineligible('invalid-profile')
  const dshSection = isLooseRecord(manifest.dsh) ? manifest.dsh : undefined
  const profileSection = dshSection !== undefined && isLooseRecord(dshSection.profile) ? dshSection.profile : undefined
  const rawBundles = profileSection?.bundles
  const dependencies = isLooseRecord(manifest.dependencies) ? manifest.dependencies : undefined
  const { RETIRED_BUNDLES, INSTALLATION_OWNED_PROFILE_TUPLES } = officialBundles
  const tuple = Array.isArray(rawBundles) && Object.hasOwn(INSTALLATION_OWNED_PROFILE_TUPLES, input.profileName)
    ? INSTALLATION_OWNED_PROFILE_TUPLES[input.profileName] : undefined
  if (existsSync(join(input.profileDir, LINK_PROJECTION_DIR))
    || (Array.isArray(rawBundles) && Array.isArray(tuple) && tuple.length === rawBundles.length
      && tuple.every((value, index) => value === rawBundles[index]))
    || (Array.isArray(rawBundles) && rawBundles.some(value => typeof value === 'string' && RETIRED_BUNDLES.has(value)))
    || (Array.isArray(rawBundles) && rawBundles.includes(CUA_RETIRED_BUNDLE))
    || (dependencies !== undefined && Object.hasOwn(dependencies, CUA_RETIRED_BUNDLE))) {
    return ineligible('profile-migration-required')
  }
  if (!Array.isArray(rawBundles) || rawBundles.length === 0
    || rawBundles.some(value => typeof value !== 'string' || value === '')) return ineligible('invalid-profile')
  const bundles = rawBundles as string[]
  const baseIndex = bundles.indexOf(FIRST_PARTY_BASE_BUNDLE)
  const pituiIndex = bundles.indexOf(FIRST_PARTY_PITUI_BUNDLE)
  if (new Set(bundles).size !== bundles.length || baseIndex < 0 || pituiIndex < 0 || baseIndex >= pituiIndex) {
    return ineligible('invalid-profile')
  }

  const allBundleLayers: unknown[][] = []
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
        if (!sameRoot) return ineligible('pitui-root-mismatch')
      }
      const bundleManifest: unknown = appBoot.readProfileManifest(DIAGNOSTIC_BIN, bundleDir)
      const bundleDsh = isLooseRecord(bundleManifest) && isLooseRecord(bundleManifest.dsh)
        ? bundleManifest.dsh : undefined
      const bundle = bundleDsh !== undefined && isLooseRecord(bundleDsh.bundle) ? bundleDsh.bundle : undefined
      if (bundle === undefined) return ineligible('invalid-profile')
      const patches: unknown[] = []
      for (const patchPath of appBoot.bundlePatchPaths(bundleDir, bundle)) {
        patches.push(...appBoot.loadOverlayPatches(DIAGNOSTIC_BIN, patchPath))
      }
      allBundleLayers.push(patches)
    } catch {
      return ineligible('invalid-profile')
    }
  }

  let profilePatches: unknown[]
  let homePatches: unknown[]
  try {
    profilePatches = appBoot.loadOptionalPatches(DIAGNOSTIC_BIN, join(input.profileDir, appBoot.PROFILE_PATCH_FILENAME)) ?? []
    homePatches = appBoot.loadOptionalPatches(DIAGNOSTIC_BIN, join(input.dshHome, appBoot.PROFILE_PATCH_FILENAME)) ?? []
  } catch {
    return ineligible('invalid-profile')
  }
  let composed: unknown[]
  try {
    composed = appBoot.composeEntries([...allBundleLayers, profilePatches, homePatches])
  } catch {
    return ineligible('invalid-profile')
  }

  const rows: LooseRecord[] = []
  const rowById = new Map<string, LooseRecord>()
  const topLevelById = new Map<string, LooseRecord>()
  const inspectRows = (
    entries: readonly unknown[], topLevel: boolean,
  ): SupervisorOverlayProjectionIneligibleReason | undefined => {
    for (const entry of entries) {
      if (!isLooseRecord(entry) || typeof entry.id !== 'string' || entry.id === ''
        || typeof entry.name !== 'string' || entry.name === '') return 'opaque-structure'
      if (isIncludeName(entry.name)) return 'opaque-structure'
      if (rowById.has(entry.id)) {
        return STARTUP_ROW_IDS.has(entry.id) ? 'startup-row-modified' : 'duplicate-row-id'
      }
      rowById.set(entry.id, entry)
      if (topLevel) {
        rows.push(entry)
        topLevelById.set(entry.id, entry)
      }
      if (entry.group === true && Array.isArray(entry.config)) {
        const reason = inspectRows(entry.config, false)
        if (reason !== undefined) return reason
      }
    }
    return undefined
  }
  const rowReason = inspectRows(composed, true)
  if (rowReason !== undefined) return ineligible(rowReason)
  for (const id of STARTUP_ROW_IDS) {
    const row = topLevelById.get(id)
    if (row === undefined || row.group === true || row.name !== EXPECTED_STARTUP_NAMES[id]
      || row.disabled !== undefined) return ineligible('startup-row-modified')
  }

  const knownIds = new Set(rowById.keys())
  const protectedUserTouchedIds = new Set<string>()
  const collectEntryIds = (entries: readonly unknown[], seen = new WeakSet<object>()): string[] => {
    if (seen.has(entries)) return []
    seen.add(entries)
    const ids: string[] = []
    for (const entry of entries) {
      if (!isLooseRecord(entry) || typeof entry.id !== 'string' || entry.id === '') continue
      ids.push(entry.id)
      if (entry.group === true && Array.isArray(entry.config)) ids.push(...collectEntryIds(entry.config, seen))
    }
    return ids
  }
  const inspectInserted = (
    entries: readonly unknown[], seen = new WeakSet<object>(),
  ): SupervisorOverlayProjectionIneligibleReason | undefined => {
    if (seen.has(entries)) return 'invalid-user-overlay'
    seen.add(entries)
    try {
      for (const inserted of entries) {
        if (!isLooseRecord(inserted)) return 'invalid-user-overlay'
        const { id: insertedId, name: insertedName } = inserted
        if (typeof insertedId !== 'string' || insertedId === ''
          || typeof insertedName !== 'string' || insertedName === '') return 'invalid-user-overlay'
        if (STARTUP_ROW_IDS.has(insertedId)) return 'startup-row-modified'
        if (isIncludeName(insertedName)) return 'opaque-structure'
        if (knownIds.has(insertedId)) return 'duplicate-row-id'
        knownIds.add(insertedId)
        rowById.set(insertedId, inserted)
        protectedUserTouchedIds.add(insertedId)
        if (inserted.group === true && Array.isArray(inserted.config)) {
          const reason = inspectInserted(inserted.config, seen)
          if (reason !== undefined) return reason
        }
      }
      return undefined
    } finally {
      seen.delete(entries)
    }
  }
  for (const overlayPath of input.userOverlayPaths) {
    let patches: unknown[]
    try {
      patches = appBoot.loadOverlayPatches(DIAGNOSTIC_BIN, overlayPath)
    } catch {
      return ineligible('invalid-user-overlay')
    }
    for (const patch of patches) {
      if (!isLooseRecord(patch)) return ineligible('invalid-user-overlay')
      const patchId = patch.id
      const hasId = typeof patchId === 'string' && patchId !== ''
      if (patchId !== undefined && !hasId) return ineligible('invalid-user-overlay')
      const hasInsert = Object.hasOwn(patch, 'insert') && patch.insert !== undefined
      if (!hasId && !hasInsert) return ineligible('invalid-user-overlay')
      if (hasId) {
        if (STARTUP_ROW_IDS.has(patchId)) return ineligible('startup-row-modified')
        protectedUserTouchedIds.add(patchId)
      }
      if (hasInsert) {
        if (!Array.isArray(patch.insert)) return ineligible('invalid-user-overlay')
        const reason = inspectInserted(patch.insert)
        if (reason !== undefined) return ineligible(reason)
        if (hasId) {
          const target = rowById.get(patchId)
          if (target?.group === true && Array.isArray(target.config)) {
            rowById.set(patchId, { ...target, config: [...target.config, ...patch.insert] })
          }
        }
        continue
      }
      const target = hasId ? rowById.get(patchId) : undefined
      const wasGroup = target?.group === true
      if (Object.hasOwn(patch, 'group') && patch.group !== undefined && patch.group !== null
        && typeof patch.group !== 'boolean') return ineligible('invalid-user-overlay')
      const hasConfig = Object.hasOwn(patch, 'config')
      const groupOverride = patch.group
      const groupAfter = groupOverride === undefined ? wasGroup : groupOverride === true
      const targetConfig = target?.config
      if (wasGroup && hasConfig && Array.isArray(targetConfig)) {
        for (const id of collectEntryIds(targetConfig)) {
          knownIds.delete(id)
          rowById.delete(id)
        }
      }
      if ((wasGroup || groupOverride === true) && hasConfig && groupAfter) {
        if (!Array.isArray(patch.config)) return ineligible('invalid-user-overlay')
        const reason = inspectInserted(patch.config)
        if (reason !== undefined) return ineligible(reason)
      } else if (groupOverride === true && !wasGroup && !hasConfig) {
        if (!Array.isArray(targetConfig)) return ineligible('invalid-user-overlay')
        const reason = inspectInserted(targetConfig)
        if (reason !== undefined) return ineligible(reason)
      }
      if (target !== undefined && (Object.hasOwn(patch, 'group') || hasConfig)) {
        rowById.set(patchId as string, {
          ...target,
          ...(Object.hasOwn(patch, 'group') ? { group: patch.group } : {}),
          ...(hasConfig ? { config: patch.config } : {}),
        })
      }
    }
  }

  const disableEntries: ManagedSupervisorOverlayEntry[] = []
  for (const row of rows) {
    const id = row.id as string
    if (STARTUP_ROW_IDS.has(id) || protectedUserTouchedIds.has(id)) continue
    disableEntries.push(row.group === true
      ? { id, name: row.name as string, disabled: true, group: false }
      : { id, name: row.name as string, disabled: true })
  }
  if (disableEntries.length === 0) return ineligible('no-eligible-rows')
  disableEntries.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const content = serializeCanonicalManagedOverlay(disableEntries)
  return {
    kind: 'eligible',
    schemaVersion: SUPERVISOR_OVERLAY_SCHEMA_VERSION,
    filename: managedOverlayFilename(content),
    content,
    entries: disableEntries,
  }
}

/**
 * Verify that one on-disk managed overlay is the unique allowed projection of
 * the current official Profile, without writing anything.
 */
export function verifyManagedSupervisorOverlayFile(
  input: VerifyManagedSupervisorOverlayFileInput,
): ManagedSupervisorOverlayVerificationResult {
  const inspected = inspectManagedSupervisorOverlayFile(input.overlayPath)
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
  if (basename(inspected.path) !== projection.filename || inspected.content !== projection.content) {
    return { ok: false, looksManaged: true, reason: 'projection-mismatch' }
  }
  return { ok: true, path: inspected.path, entries: projection.entries }
}
