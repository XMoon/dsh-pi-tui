/**
 * Runtime qualification for the official JSONL persistence backend.
 *
 * The Host accepted-input history index may compare a persisted source revision
 * across Host restarts ONLY while the exact official persistence binding, its
 * actual Loader provider entry, its effective root/compression config and the
 * installed official package identities all belong to the same release. Every
 * other runtime is simply unqualified and the history index keeps its ordinary
 * official replay path.
 *
 * Authority is captured at most once per full pass (or one independent point
 * replay) and is a short-lived pass object, never a service or a durable store.
 * It answers one question only: does this actual persistence binding and this
 * actual snapshot metadata allow the same-version durable-revision comparison? It
 * does not decide whether a projection is complete, whether the index is ready
 * or whether Session files may be read.
 *
 * The upstream public revision API remains instance-scoped; this module is the
 * narrow, runtime-qualified exception the repository accepts for derived
 * metadata.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/history-search-revision-authority
 */

import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { symbols } from '@deepseek-ai/cordis'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import {
  HISTORY_SEARCH_SOURCE_PROOF_CONTRACT_VERSION,
  stableJson,
  type HistorySourceProofBasis,
} from './history-search-index.ts'

/** Cordis `FiberState.ACTIVE` (the enum is a const enum with no runtime value). */
const FIBER_ACTIVE = 2

const APP_PACKAGE = '@deepseek-ai/dsh'
const PROVIDER_PACKAGE = '@deepseek-ai/dsh-session-persistence-jsonl'
const SEAM_PACKAGE = '@deepseek-ai/dsh-session-persistence'
const SESSION_PACKAGE = '@deepseek-ai/dsh-session'
const SESSION_FORMAT_PACKAGE = '@deepseek-ai/dsh-session-format'

/** One captured pass-scoped authority; never stored as service state. */
export interface HistoryRevisionAuthority {
  /** The exact raw persistence service instance this authority was proven against. */
  readonly service: object
  /** The official process-local persistence identity of that instance. */
  readonly identity: symbol
  /** The canonical install/config scope digest of this authority. */
  readonly scopeKey: string
  /** The effective normalized absolute persistence root. */
  readonly root: string
  /** The effective physical codec of that root. */
  readonly codec: 'none' | 'zstd'
  /** Lightweight synchronous recheck of the captured runtime binding. */
  isCurrent(): boolean
}

/**
 * The official snapshot metadata a cold source proof can be derived from. Only
 * these classified facts are consumed; this module never reads source files.
 */
export interface HistoryRevisionSnapshotLike {
  readonly formatStatus?: 'current' | 'migration-required'
  readonly location?: { readonly kind: string; readonly path: string }
  readonly revision?: unknown
}

/** The narrow official `profileContext` face this qualification consumes. */
interface ProfileContextLike {
  readonly dir: string
  readonly installAnchor: string
}

/** One resolved official package (the Loader tree's own package lookup). */
interface PluginPackageLike {
  readonly name: string
  readonly version: string | undefined
  readonly dir: string
  readonly manifestPath: string
}

/** The narrow official `pluginPackages` face this qualification consumes. */
interface PluginPackagesLike {
  readonly resolution: unknown
  packageOf(specifier: string, parentURL: string): PluginPackageLike | undefined
}

/** The narrow official Loader face this qualification consumes. */
interface LoaderLike {
  entries(): Iterable<ProviderEntryLike>
}

/** The structural Loader entry fields this qualification consumes. */
interface ProviderEntryLike {
  readonly options: { readonly name: string }
  readonly fiber?: Fiber
  readonly disabled: boolean
  readonly ctx: Context
  readonly parent: { readonly tree: { readonly ctx: { readonly baseUrl?: string } } }
}

/** The effective JSONL provider config the authority is proven against. */
interface JsonlConfigLike {
  readonly root: string
  readonly compression: 'none' | 'zstd'
}

interface StaticInstallFacts {
  readonly qualified: true
  readonly canonicalAnchorPath: string
  readonly appVersion: string
  readonly providerManifestPath: string
  readonly providerSeamManifestPath: string
  readonly anchorSeamManifestPath: string
  readonly sessionManifestPath: string
  readonly sessionFormatManifestPath: string
}

type StaticInstallState = StaticInstallFacts | { readonly qualified: false }

const staticInstallCache = new Map<string, Promise<StaticInstallState>>()

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The raw service instance behind a Cordis traceable proxy. */
function serviceIdentity(value: object): object {
  return (value as { readonly [symbols.original]?: object })[symbols.original] ?? value
}

function isDirectoryStat(value: { isDirectory(): boolean }): boolean {
  return value.isDirectory()
}

function readJsonObject(bytes: Buffer, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(bytes.toString('utf8'))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`history revision authority: ${label} is not a JSON object`)
  }
  return parsed as Record<string, unknown>
}

/** One ordinary metadata boundary failure: simply "not qualified". */
class QualificationBoundaryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QualificationBoundaryError'
  }
}

/**
 * Whether one failure is an ordinary metadata/resolution boundary failure that
 * simply means "not qualified". A programmer error is rethrown instead of being
 * silently converted into an unqualified runtime.
 */
function isQualificationFailure(error: unknown): boolean {
  if (error instanceof QualificationBoundaryError) return true
  const code = (error as { readonly code?: unknown } | undefined)?.code
  if (typeof code !== 'string') return false
  return code === 'MODULE_NOT_FOUND'
    || code === 'ERR_MODULE_NOT_FOUND'
    || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    || code === 'ENOENT'
    || code === 'ENOTDIR'
}

/** The canonical absolute path of a resolved file, refusing a directory. */
async function canonicalFile(path: string): Promise<string> {
  const canonical = await realpath(path)
  const metadata = await stat(canonical)
  if (!metadata.isFile()) throw new QualificationBoundaryError('history revision authority: expected a regular file')
  return canonical
}

async function matchingManifest(
  requireFrom: ReturnType<typeof createRequire>,
  packageName: string,
  appVersion: string,
): Promise<string | undefined> {
  const manifestPath = await canonicalFile(requireFrom.resolve(`${packageName}/package.json`))
  const manifest = readJsonObject(await readFile(manifestPath), `${packageName} manifest`)
  if (manifest.name !== packageName || manifest.version !== appVersion) return undefined
  return manifestPath
}

async function readStaticInstallFacts(installAnchor: string): Promise<StaticInstallState> {
  const canonicalAnchorPath = await canonicalFile(installAnchor)
  const appManifest = readJsonObject(await readFile(canonicalAnchorPath), 'application manifest')
  if (appManifest.name !== APP_PACKAGE) return { qualified: false }
  const appVersion = appManifest.version
  if (typeof appVersion !== 'string' || appVersion === '') return { qualified: false }

  const anchorRequire = createRequire(canonicalAnchorPath)
  const providerManifestPath = await matchingManifest(anchorRequire, PROVIDER_PACKAGE, appVersion)
  if (providerManifestPath === undefined) return { qualified: false }
  const providerRequire = createRequire(providerManifestPath)
  const providerSeamManifestPath = await matchingManifest(providerRequire, SEAM_PACKAGE, appVersion)
  if (providerSeamManifestPath === undefined) return { qualified: false }
  const anchorSeamManifestPath = await matchingManifest(anchorRequire, SEAM_PACKAGE, appVersion)
  if (anchorSeamManifestPath === undefined) return { qualified: false }
  const sessionManifestPath = await matchingManifest(providerRequire, SESSION_PACKAGE, appVersion)
  if (sessionManifestPath === undefined) return { qualified: false }
  const sessionFormatManifestPath = await matchingManifest(providerRequire, SESSION_FORMAT_PACKAGE, appVersion)
  if (sessionFormatManifestPath === undefined) return { qualified: false }
  return {
    qualified: true,
    canonicalAnchorPath,
    appVersion,
    providerManifestPath,
    providerSeamManifestPath,
    anchorSeamManifestPath,
    sessionManifestPath,
    sessionFormatManifestPath,
  }
}

async function loadStaticInstallState(installAnchor: string): Promise<StaticInstallState> {
  const existing = staticInstallCache.get(installAnchor)
  if (existing !== undefined) return existing
  const pending = readStaticInstallFacts(installAnchor)
  staticInstallCache.set(installAnchor, pending)
  try {
    return await pending
  } catch (error) {
    if (staticInstallCache.get(installAnchor) === pending) staticInstallCache.delete(installAnchor)
    throw error
  }
}

/**
 * Capture the pass-scoped revision authority of the official JSONL backend.
 *
 * The passed `persistence` must be the EXACT raw service the consumer Context
 * resolves; every step below is a positive fact. Missing, ambiguous or
 * differently-resolved facts yield `undefined` (normal official replay). An
 * abort propagates and an unexpected programmer error is not swallowed.
 */
export async function captureHistoryRevisionAuthority(
  ctx: Context,
  persistence: object,
  signal: AbortSignal,
): Promise<HistoryRevisionAuthority | undefined> {
  try {
    return await capture(ctx, persistence, signal)
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted()
    if (isQualificationFailure(error)) return undefined
    throw error
  }
}

async function capture(
  ctx: Context,
  persistence: object,
  signal: AbortSignal,
): Promise<HistoryRevisionAuthority | undefined> {
  signal.throwIfAborted()
  if (process.platform !== 'linux' && process.platform !== 'darwin') return undefined
  if (Number.parseInt(process.versions.node, 10) < 24) return undefined
  const identity = (persistence as { readonly identity?: unknown }).identity
  if (typeof identity !== 'symbol') return undefined
  const rawPersistence = serviceIdentity(persistence)
  if ((rawPersistence as { readonly identity?: unknown }).identity !== identity) return undefined

  // 1. The consumer Context must resolve the SAME raw persistence service.
  const resolved = ctx.reflect.get('sessionPersistence') as object | undefined
  if (resolved === undefined || serviceIdentity(resolved) !== rawPersistence) return undefined
  signal.throwIfAborted()

  // 2. Static installation facts (official release identity) are cached per
  // process/anchor; only the live binding facts are re-proven per pass.
  const resolvedProfileContext = ctx.reflect.get('profileContext') as ProfileContextLike | undefined
  if (resolvedProfileContext === undefined
    || typeof resolvedProfileContext.dir !== 'string'
    || typeof resolvedProfileContext.installAnchor !== 'string') {
    return undefined
  }
  const profileContext = serviceIdentity(resolvedProfileContext) as unknown as ProfileContextLike
  const staticState = await loadStaticInstallState(profileContext.installAnchor)
  signal.throwIfAborted()
  if (!staticState.qualified) return undefined
  const facts = staticState

  // 3. The official Loader must have exactly ONE active, enabled JSONL
  // provider entry whose own context resolves this exact persistence instance.
  const loader = ctx.reflect.get('loader') as LoaderLike | undefined
  if (loader === undefined) return undefined
  const liveEntries = [...loader.entries()]
  const providerEntries = liveEntries.filter(candidate =>
    candidate.options.name === PROVIDER_PACKAGE
    && !candidate.disabled
    && candidate.fiber !== undefined
    && candidate.fiber.state === FIBER_ACTIVE)
  if (providerEntries.length !== 1) return undefined
  const entry = providerEntries[0]!
  const providerFiber = entry.fiber!
  const entryPersistence = entry.ctx.reflect.get('sessionPersistence') as object | undefined
  if (entryPersistence === undefined || serviceIdentity(entryPersistence) !== rawPersistence) return undefined

  // 4. The ACTUAL effective config of that provider entry: a non-empty
  // absolute root and the official codec, matching this persistence instance.
  const effectiveConfig = providerFiber.effectiveConfig
  if (effectiveConfig === null || typeof effectiveConfig !== 'object') return undefined
  const configRoot = (effectiveConfig as { readonly root?: unknown }).root
  const compression = (effectiveConfig as { readonly compression?: unknown }).compression
  if (typeof configRoot !== 'string' || configRoot === '' || !isAbsolute(configRoot)) return undefined
  if (compression !== 'none' && compression !== 'zstd') return undefined
  signal.throwIfAborted()
  const normalizedRoot = resolve(configRoot)
  const persistenceId = (rawPersistence as { readonly persistenceId?: unknown }).persistenceId
  if (persistenceId !== JSON.stringify(['jsonl', normalizedRoot])) return undefined
  const canonicalRoot = await realpath(normalizedRoot)
  signal.throwIfAborted()
  if (!isDirectoryStat(await stat(canonicalRoot))) return undefined
  signal.throwIfAborted()

  const realProfileDir = await realpath(profileContext.dir)
  signal.throwIfAborted()

  // 5. The Loader's OWN package resolution must identify the provider entry's
  // package at the exact same official release.
  const pluginPackages = ctx.get('pluginPackages') as PluginPackagesLike | undefined
  if (pluginPackages === undefined) return undefined
  const pluginPackagesRaw = serviceIdentity(pluginPackages) as PluginPackagesLike
  const resolution = pluginPackagesRaw.resolution
  const baseUrl = entry.parent?.tree?.ctx?.baseUrl
  if (typeof baseUrl !== 'string') return undefined
  const providerPackage = pluginPackagesRaw.packageOf(entry.options.name, baseUrl)
  if (providerPackage === undefined
    || providerPackage.name !== PROVIDER_PACKAGE
    || providerPackage.version !== facts.appVersion) return undefined

  // 6. The scope digest binds every captured fact that can change projection
  // semantics. Identical content under a different install path or Node
  // version conservatively misses and rebuilds once.
  const scopeKey = sha256(Buffer.from(stableJson([
    'pitui-history-revision-authority',
    HISTORY_SEARCH_SOURCE_PROOF_CONTRACT_VERSION,
    realProfileDir,
    normalizedRoot,
    canonicalRoot,
    compression,
    APP_PACKAGE,
    facts.appVersion,
    facts.canonicalAnchorPath,
    PROVIDER_PACKAGE,
    facts.appVersion,
    facts.providerManifestPath,
    SEAM_PACKAGE,
    facts.appVersion,
    facts.providerSeamManifestPath,
    facts.anchorSeamManifestPath,
    facts.sessionManifestPath,
    facts.sessionFormatManifestPath,
    process.platform,
    process.arch,
    process.versions.node,
  ]), 'utf8'))

  // 7. Final synchronous recheck after every async boundary: the captured
  // runtime facts must still be the live ones before this pass may use them.
  const isCurrent = (): boolean => {
    const current = ctx.reflect.get('sessionPersistence') as object | undefined
    if (current === undefined || serviceIdentity(current) !== rawPersistence) return false
    if ((current as { readonly identity?: unknown }).identity !== identity) return false
    const entryService = entry.ctx.reflect.get('sessionPersistence') as object | undefined
    if (entryService === undefined || serviceIdentity(entryService) !== rawPersistence) return false
    if (![...loader.entries()].includes(entry)) return false
    if (entry.fiber !== providerFiber) return false
    if (entry.disabled || providerFiber.state !== FIBER_ACTIVE) return false
    const currentConfig = providerFiber.effectiveConfig as Partial<JsonlConfigLike> | undefined
    if (currentConfig === null || typeof currentConfig !== 'object') return false
    if (currentConfig.root !== configRoot || currentConfig.compression !== compression) return false
    if ((rawPersistence as { readonly persistenceId?: unknown }).persistenceId !== persistenceId) return false
    const currentProfileContext = ctx.reflect.get('profileContext') as ProfileContextLike | undefined
    if (currentProfileContext === undefined) return false
    if (serviceIdentity(currentProfileContext) !== profileContext) return false
    if (currentProfileContext.dir !== profileContext.dir) return false
    if (currentProfileContext.installAnchor !== profileContext.installAnchor) return false
    const currentPackages = ctx.get('pluginPackages') as object | undefined
    if (currentPackages === undefined || serviceIdentity(currentPackages) !== pluginPackagesRaw) return false
    if (pluginPackagesRaw.resolution !== resolution) return false
    return true
  }
  if (!isCurrent()) return undefined
  signal.throwIfAborted()
  return {
    service: rawPersistence,
    identity,
    scopeKey,
    root: normalizedRoot,
    codec: compression,
    isCurrent,
  }
}

/**
 * Derive the exact persistable source basis of ONE selected official snapshot.
 *
 * This is pure metadata classification: it never stats, opens, reads or
 * resolves the source path. A missing or differently-classified fact — a live
 * record is vetoed by the Host, not here — yields `undefined`.
 */
export function sourceProofBasis(
  authority: HistoryRevisionAuthority,
  snapshot: HistoryRevisionSnapshotLike,
): HistorySourceProofBasis | undefined {
  if (!authority.isCurrent()) return undefined
  if (snapshot.formatStatus !== 'current') return undefined
  const location = snapshot.location
  if (location === undefined || location.kind !== 'jsonl') return undefined
  const revision = snapshot.revision
  if (typeof revision !== 'string' || revision === '') return undefined
  if (typeof location.path !== 'string' || !isAbsolute(location.path)) return undefined
  const normalizedPath = resolve(location.path)
  const relativePath = relative(authority.root, normalizedPath)
  if (relativePath === '' || isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    return undefined
  }
  const suffix = authority.codec === 'zstd' ? '.jsonl.zstd' : '.jsonl'
  if (!normalizedPath.endsWith(suffix)) return undefined
  return {
    scopeKey: authority.scopeKey,
    sourcePath: normalizedPath,
    sourceRevision: revision,
  }
}
