/**
 * The Plugin Manager pure mapping (Pre-M3 PR2): the official package/profile
 * records mapped onto the detached {@link PluginManagerPort} facts. Both the
 * Direct Host service and the generated `pluginManager` Remote return the
 * SAME official record types, so both adapters share this ONE mapping and the
 * presentation semantics can never drift between them.
 *
 * Nothing here names a transport, a Cordis context, a Host service or a
 * `RemoteResult`: only record shapes and detached facts.
 *
 * Full contract: docs/architecture/host-client.md (Host authority and
 * currentness) and docs/architecture/surfaces.md (controller/workspace).
 * @module @xmoon76/dsh-pi-tui/runtime/plugin-manager-mapping
 */

import type {
  BundleInfo,
  ChangeResult,
  IncompatiblePlugin,
  ManagementError,
  PackageResult,
  PluginInfo,
  PluginInstallLogChunk,
  PluginInstallProgress,
  PluginInstallRequestId,
  PluginRegistries,
  PluginSpecInspection,
  PluginUpdateProgress,
  PluginUpdateResult,
  PluginVersion,
  PluginVersionList,
  RegistryAttempt,
} from '@deepseek-ai/dsh-plugin-manager'
import type {
  PluginBundleFact,
  PluginBundleRowFact,
  PluginChangeFact,
  PluginErrorFact,
  PluginExemptionFact,
  PluginIncompatibleFact,
  PluginInstallLogFact,
  PluginInstallPhaseFact,
  PluginManagerInventory,
  PluginManagerSnapshot,
  PluginPackageResultFact,
  PluginRegistriesFact,
  PluginRegistryAttemptFact,
  PluginRowFact,
  PluginSpecInspectionFact,
  PluginUpdateProgressFact,
  PluginUpdateResultFact,
  PluginVersionFact,
  PluginVersionListFact,
} from './plugin-manager-port.ts'

/** The official localized-text shape (`@deepseek-ai/dsh-package-manifest`),
 * structural so this module never imports the private manifest package. */
type LocalizedTextLike = string | { readonly en: string }

/** Generate one install request id (the branded shape is a plain string). */
export function pluginInstallRequestId(value: string): PluginInstallRequestId {
  return value as PluginInstallRequestId
}

/** Resolve one official localized text to the English fallback. */
function localizedText(value: LocalizedTextLike | undefined): string | undefined {
  if (value === undefined) return undefined
  return typeof value === 'string' ? value : value.en
}

function detachIncompatible(entry: IncompatiblePlugin): PluginIncompatibleFact {
  return Object.freeze({
    name: entry.name,
    version: entry.version,
    runtimeVersion: entry.runtimeVersion,
    requirements: Object.freeze({ ...entry.requirements }),
  })
}

function detachError(error: ManagementError | undefined): PluginErrorFact | undefined {
  if (error === undefined) return undefined
  return Object.freeze({
    code: error.code,
    ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
    ...(error.incompatible === undefined
      ? {}
      : { incompatible: Object.freeze(error.incompatible.map(detachIncompatible)) }),
  })
}

function pickMeta(meta: { readonly title?: LocalizedTextLike; readonly description?: LocalizedTextLike }): {
  title?: string
  description?: string
} {
  const title = localizedText(meta.title)
  const description = localizedText(meta.description)
  return {
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
  }
}

function detachBundle(bundle: BundleInfo): PluginBundleFact {
  const rows: PluginBundleRowFact[] = bundle.rows.map(row => Object.freeze({
    rowId: row.rowId,
    moduleName: row.moduleName,
    ...(row.meta === undefined ? {} : pickMeta(row.meta)),
    ...(row.entryId === undefined ? {} : { entryId: String(row.entryId) }),
  }))
  return Object.freeze({
    name: bundle.name,
    official: bundle.official,
    availability: bundle.availability,
    ...(bundle.installTarget === undefined
      ? {}
      : { installTarget: Object.freeze({ spec: bundle.installTarget.spec, version: bundle.installTarget.version }) }),
    ...(bundle.version === undefined ? {} : { version: bundle.version }),
    ...(bundle.meta === undefined ? {} : pickMeta(bundle.meta)),
    ...(bundle.description === undefined ? {} : { description: bundle.description }),
    ...(bundle.listedByDefault === undefined ? {} : { listedByDefault: bundle.listedByDefault }),
    enabled: bundle.enabled,
    installed: bundle.installed,
    optional: bundle.optional,
    ...(bundle.source === undefined ? {} : { source: bundle.source }),
    removable: bundle.removable,
    ...(bundle.update === undefined ? {} : { update: bundle.update }),
    ...(bundle.readOnlyReason === undefined ? {} : { readOnlyReason: bundle.readOnlyReason }),
    ...(bundle.error === undefined ? {} : { error: detachError(bundle.error) }),
    rows: Object.freeze(rows),
    overrides: Object.freeze([...bundle.overrides]),
  })
}

function detachPlugin(entry: PluginInfo): PluginRowFact {
  const addressable = 'patchId' in entry
  return Object.freeze({
    entryId: String(entry.entryId),
    moduleName: entry.moduleName,
    ...(entry.meta === undefined ? {} : pickMeta(entry.meta)),
    enabled: entry.enabled,
    fiberPhase: entry.fiberPhase,
    ...(addressable ? { patchId: entry.patchId } : { readOnlyReason: entry.readOnlyReason }),
  })
}

function detachRegistries(registries: PluginRegistries): PluginRegistriesFact {
  return Object.freeze({
    registry: registries.registry,
    fallbackRegistries: Object.freeze([...registries.fallbackRegistries]),
    resolved: registries.resolved,
  })
}

/** The official synchronous exemption read's value shape. */
export interface PluginExemptionsValue {
  readonly exemptions: Record<string, string[]>
  readonly warnings: string[]
}

function detachExemptions(value: PluginExemptionsValue): readonly PluginExemptionFact[] {
  return Object.freeze(Object.entries(value.exemptions)
    .map(([packageVersion, runtimeVersions]) => Object.freeze({
      packageVersion,
      runtimeVersions: Object.freeze([...runtimeVersions]),
    })))
}

/** Host bundle and plugin rows mapped together onto detached inventory facts. */
export interface PluginManagerInventoryInput {
  readonly bundles: readonly BundleInfo[]
  readonly plugins: readonly PluginInfo[]
  /** Exact Loader entry ids the CURRENT Client mount owner created. */
  readonly ownedClientEntryIds?: ReadonlySet<string>
}

/** Map Host Loader plugin rows onto detached, frozen row facts. */
export function detachPluginRows(
  plugins: readonly PluginInfo[],
  ownedClientEntryIds?: ReadonlySet<string>,
): readonly PluginRowFact[] {
  return Object.freeze(
    (ownedClientEntryIds === undefined
      ? plugins
      : plugins.filter(plugin => !ownedClientEntryIds.has(String(plugin.entryId))))
      .map(detachPlugin),
  )
}

/** Map one inventory read (bundles + plugins) onto detached, frozen facts. */
export function detachPluginManagerInventory(input: PluginManagerInventoryInput): PluginManagerInventory {
  return Object.freeze({
    bundles: Object.freeze(input.bundles.map(detachBundle)),
    // A Direct process mounts opted-in `./tui` packages as ephemeral
    // Client-local Loader entries. Only entries PROVEN owned by the current
    // Client mount owner are excluded; a legitimate profile/Host row that
    // merely reuses the naming shape stays visible and manageable.
    plugins: detachPluginRows(input.plugins, input.ownedClientEntryIds),
  })
}

/** Everything the read-only management surface renders, read together. */
export interface PluginManagerSnapshotInput extends PluginManagerInventoryInput {
  readonly registries: PluginRegistries
  readonly exemptions: PluginExemptionsValue
}

/** Map one complete snapshot read onto the detached surface facts. */
export function detachPluginManagerSnapshot(input: PluginManagerSnapshotInput): PluginManagerSnapshot {
  const inventory = detachPluginManagerInventory(input)
  return Object.freeze({
    bundles: inventory.bundles,
    plugins: inventory.plugins,
    registries: detachRegistries(input.registries),
    exemptions: detachExemptions(input.exemptions),
    exemptionWarnings: Object.freeze([...input.exemptions.warnings]),
  })
}

function detachPackageResult(result: PackageResult): PluginPackageResultFact {
  return Object.freeze({
    exitCode: result.exitCode,
    output: result.output,
    truncated: result.truncated,
    ...(typeof result.logPath === 'string' && result.logPath !== '' ? { logPath: result.logPath } : {}),
    ...(result.kind === undefined ? {} : { kind: result.kind }),
    ...(result.timedOut === undefined ? {} : { timedOut: result.timedOut }),
    ...(result.incompatible === undefined
      ? {}
      : { incompatible: Object.freeze(result.incompatible.map(detachIncompatible)) }),
    ...(result.unmet === undefined ? {} : { unmet: result.unmet }),
  })
}

/** Map one persisted change and its observed application outcome. */
export function detachChange(result: ChangeResult): PluginChangeFact {
  return Object.freeze({
    changed: result.changed,
    application: result.application,
    ...(result.restartReason === undefined ? {} : { restartReason: result.restartReason }),
    stage: result.stage,
    target: result.target,
    ...(result.enabled === undefined ? {} : { enabled: result.enabled }),
    ...(result.error === undefined ? {} : { error: detachError(result.error) }),
    ...(result.warnings === undefined ? {} : { warnings: Object.freeze([...result.warnings]) }),
    ...(result.bundle === undefined ? {} : { bundle: result.bundle }),
    ...(result.version === undefined ? {} : { version: result.version }),
    ...(result.pendingBuilds === undefined ? {} : { pendingBuilds: Object.freeze([...result.pendingBuilds]) }),
    ...(result.approvedBuilds === undefined ? {} : { approvedBuilds: Object.freeze([...result.approvedBuilds]) }),
    ...(result.packageResult === undefined ? {} : { packageResult: detachPackageResult(result.packageResult) }),
    ...(result.registries === undefined ? {} : { registries: Object.freeze([...result.registries]) }),
    ...(result.failedAt === undefined ? {} : { failedAt: result.failedAt }),
  })
}

/** Map what a spec names before installation. */
export function detachInspection(inspection: PluginSpecInspection): PluginSpecInspectionFact {
  if (inspection.status === 'accepted') {
    return Object.freeze({
      status: 'accepted',
      kind: inspection.kind,
      ...(inspection.name === undefined ? {} : { name: inspection.name }),
      ...(inspection.version === undefined ? {} : { version: inspection.version }),
      ...(inspection.description === undefined ? {} : { description: inspection.description }),
      bundle: inspection.bundle,
      registry: inspection.registry,
      ...(inspection.host === undefined ? {} : { host: inspection.host }),
    })
  }
  return Object.freeze({
    status: 'refused',
    problem: inspection.problem,
    reason: inspection.reason,
    ...(inspection.registries === undefined ? {} : { registries: Object.freeze([...inspection.registries]) }),
  })
}

/** Map one official install-phase announcement. */
export function detachPhase(progress: PluginInstallProgress): PluginInstallPhaseFact {
  return Object.freeze({
    requestId: String(progress.requestId),
    phase: progress.phase,
    ...(progress.attempt === undefined
      ? {}
      : {
        attempt: Object.freeze({
          registry: progress.attempt.registry,
          index: progress.attempt.index,
          total: progress.attempt.total,
        }),
      }),
  })
}

/** Map one pnpm output chunk. */
export function detachLog(chunk: PluginInstallLogChunk): PluginInstallLogFact {
  return Object.freeze({
    ...(chunk.requestId === undefined ? {} : { requestId: String(chunk.requestId) }),
    jobId: chunk.jobId,
    stream: chunk.stream,
    text: chunk.text,
  })
}

function detachRegistryAttempt(attempt: RegistryAttempt): PluginRegistryAttemptFact {
  return Object.freeze({
    registry: attempt.registry,
    ...(attempt.problem === undefined ? {} : { problem: attempt.problem }),
    ...(attempt.reason === undefined ? {} : { reason: attempt.reason }),
  })
}

function detachVersion(version: PluginVersion): PluginVersionFact {
  return Object.freeze({
    version: version.version,
    ...(version.publishedAt === undefined ? {} : { publishedAt: version.publishedAt }),
    tags: Object.freeze([...version.tags]),
    prerelease: version.prerelease,
    ...(version.deprecated === undefined ? {} : { deprecated: version.deprecated }),
    bundle: version.bundle,
    ...(version.incompatible === undefined ? {} : { incompatible: detachIncompatible(version.incompatible) }),
  })
}

/** Map one version listing with the Host's order, facts and omitted count intact. */
export function detachPluginVersionList(list: PluginVersionList): PluginVersionListFact {
  if (list.status === 'refused') {
    return Object.freeze({
      status: 'refused',
      problem: list.problem,
      reason: list.reason,
      attempts: Object.freeze(list.attempts.map(detachRegistryAttempt)),
    })
  }
  return Object.freeze({
    status: 'listed',
    installed: list.installed,
    registry: list.registry,
    attempts: Object.freeze(list.attempts.map(detachRegistryAttempt)),
    versions: Object.freeze(list.versions.map(detachVersion)),
    omitted: list.omitted,
  })
}

/** Map one update step announcement. */
export function detachPluginUpdateProgress(progress: PluginUpdateProgress): PluginUpdateProgressFact {
  return Object.freeze({
    requestId: String(progress.requestId),
    step: progress.step,
  })
}

/** Map the target outcome and the automatic restore as TWO independent results. */
export function detachPluginUpdateResult(result: PluginUpdateResult): PluginUpdateResultFact {
  return Object.freeze({
    from: result.from,
    to: result.to,
    step: result.step,
    result: detachChange(result.result),
    ...(result.restore === undefined ? {} : { restore: detachChange(result.restore) }),
  })
}
