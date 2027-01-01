/**
 * LLM provider profile and directory configuration: provider-face projections
 * over the injected config mirror plus the adapter-owned keyless-profile slot
 * rule. `RemoteConfigPort` in `config-remote.ts` owns construction; this module
 * constructs no mirror and never imports back into that module.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/config/provider
 */

import { getPath, providerOptionsFor, providerProfileProjectionOf, type ProviderCatalogEntry, type ProviderOption } from '../../../domain/catalog/provider.ts'
import type { CredentialProviderOption, ProviderCatalogSnapshot, ProviderConfigGuide, ProviderProfileConfig, ProviderProfileFacts } from '../../config-port.ts'
import type { RemoteConfigMirror } from './mirror.ts'
import { plainRecord } from './shared.ts'

const PROVIDER_SETTINGS_NS = 'llm-pi-ai'

/** The provider route grammar the adapter-owned profile-slot rule enforces
 *  (same rule the Direct adapter applies). */
const PROVIDER_ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** THE ONE adapter-owned rule for where a route's profile slot may live: the
 *  conventional `llm-pi-ai` → `providers.<route>` slot, for a VALID route
 *  that is not the deepseek official builtin. Shared by the option DTO's
 *  `canProvisionProfile` flag and by both write paths, so the flag can never
 *  advertise a slot a write would refuse (and a hostile/malformed directory
 *  entry can never redirect a write). */
function canProvisionKeylessProfile(ns: string, path: readonly string[], route: string): boolean {
  return route !== 'deepseek-official'
    && PROVIDER_ROUTE_PATTERN.test(route)
    && ns === PROVIDER_SETTINGS_NS
    && path.length === 2 && path[0] === 'providers' && path[1] === route
}

/** Map one adapter-internal merged provider option onto the port's CLIENT
 *  DTO: the Host schema facts collapse into `canProvisionProfile`. */
function remoteCredentialOptionOf(option: ProviderOption): CredentialProviderOption {
  return {
    route: option.route,
    label: option.label,
    ref: option.ref,
    configured: option.configured,
    declared: option.declared,
    namesCredential: option.namesCredential,
    group: option.group,
    canProvisionProfile: canProvisionKeylessProfile(option.settingsNs, option.settingsPath, option.route),
  }
}

/* ------------------------------------------------------------------------- *
 * Providers.
 * ------------------------------------------------------------------------- */

export class RemoteProviderProfileConfig implements ProviderProfileConfig {
  private readonly mirror: RemoteConfigMirror

  constructor(mirror: RemoteConfigMirror) {
    this.mirror = mirror
  }

  available(): boolean {
    return this.mirror.usable()
  }

  /** The merged /login options: the mirrored configurable-provider directory
   *  over its per-entry sections when present, the settings-only fallback
   *  otherwise (the same merge the Direct adapter wires). */
  listCredentialOptions(): readonly CredentialProviderOption[] {
    // The routes' credential references come from the settings namespace. A
    // failed directory read leaves the last-known ROUTES behind (after a
    // reconnect they may belong to another Host), and a failed or stale
    // settings read leaves the last-known REFERENCES behind. Neither may be
    // offered as a route→reference authority: only the builtin (whose
    // reference is a constant) stays addressable, and an explicitly typed
    // reference still resolves. The Models page reports the failure instead.
    if (this.mirror.providersFailure() !== undefined || this.mirror.readiness() !== 'ready') {
      return providerOptionsFor([], () => undefined).map(option => remoteCredentialOptionOf(option))
    }
    const directory = this.mirror.providers()
    if (directory !== undefined) {
      return providerOptionsFor(directory, entry => providerProfileProjectionOf(this.remoteProfileOf(entry)))
        .map(option => remoteCredentialOptionOf(option))
    }
    return this.settingsOnlyCatalog().options
  }

  /**
   * The ONE provider snapshot the Models page reads. The Remote mirror is
   * already ONE committed snapshot (one settings describe + one directory
   * read per generation), so the projection reads the mirror and never
   * dispatches a second wire fetch. A directory the mirror could not read
   * degrades to the settings-only fallback (the same fail-soft rule the
   * Direct adapter applies).
   */
  readCatalog(): ProviderCatalogSnapshot {
    const directory = this.mirror.providers()
    const failure = this.mirror.providersFailure()
    if (failure !== undefined) {
      // A FAILED directory read is not an empty directory: the catalog is
      // not authoritative, and the page must show the failure instead of a
      // "no providers" list.
      return { options: [], profiles: [], failure: `the provider directory could not be read: ${failure}` }
    }
    if (directory === undefined) return this.settingsOnlyCatalog()
    const rawProfiles = new Map<string, unknown>()
    for (const entry of directory) {
      if (entry.provider.length === 0 || entry.settingsNs.length === 0) continue
      rawProfiles.set(entry.provider, this.remoteProfileOf(entry))
    }
    const options = providerOptionsFor(directory, entry => providerProfileProjectionOf(this.remoteProfileOf(entry)))
      .map(option => remoteCredentialOptionOf(option))
    const profiles = options.map(option => {
      const raw = rawProfiles.get(option.route)
      // The deepseek official builtin is always addressable (the same rule
      // the Direct adapter applies).
      if (option.route === 'deepseek-official' && raw === undefined) {
        return { route: option.route, configured: true, displayName: option.label, models: [] }
      }
      return remoteProviderFactsOf(option.route, option.label, raw)
    })
    const readiness = this.mirror.readiness()
    if (readiness === 'unavailable') {
      return { options: [], profiles: [], failure: 'the configuration mirror is unavailable' }
    }
    if (readiness === 'stale') {
      // The last known values: the directory and the settings may come from
      // different generations, so the snapshot is explicitly NOT current.
      return { options, profiles, stale: true }
    }
    return { options, profiles }
  }

  /**
   * The settings-only fallback (no mirrored directory): the conventional
   * llm-pi-ai `providers` slot is the only profile location. Every profile
   * route stays a provider — a keyless profile is still a CONFIGURED
   * provider; the presence of a key is not the membership authority.
   */
  private settingsOnlyCatalog(): ProviderCatalogSnapshot {
    const section = this.mirror.namespace(PROVIDER_SETTINGS_NS)?.value
    const declared = plainRecord(plainRecord(section)?.providers)
    const entries: ProviderCatalogEntry[] = declared === undefined
      ? []
      : Object.keys(declared).map(route => ({
          provider: route,
          displayName: route,
          settingsNs: PROVIDER_SETTINGS_NS,
          settingsPath: ['providers', route],
        }))
    const options = providerOptionsFor(entries, entry => providerProfileProjectionOf(declared?.[entry.provider]))
      .map(option => remoteCredentialOptionOf(option))
    const profiles = options.map(option => {
      const raw = declared?.[option.route]
      // The deepseek official builtin is always addressable (the same rule
      // the Direct adapter applies).
      if (option.route === 'deepseek-official' && raw === undefined) {
        return { route: option.route, configured: true, displayName: option.label, models: [] }
      }
      return remoteProviderFactsOf(option.route, option.label, raw)
    })
    return { options, profiles }
  }

  /** One directory entry's profile value, read from the mirror's ONE
   *  committed snapshot (no wire dispatch). */
  private remoteProfileOf(entry: ProviderCatalogEntry): unknown {
    const section = this.mirror.namespace(entry.settingsNs)?.value
    return entry.settingsPath.length === 0 ? section : getPath(section, entry.settingsPath)
  }

  readProfile(route: string): ProviderProfileFacts {
    const directory = this.mirror.providers()
    if (directory !== undefined) {
      const entry = directory.find(candidate => candidate.provider === route)
      if (entry !== undefined) {
        const section = this.mirror.namespace(entry.settingsNs)?.value
        const profile = entry.settingsPath.length === 0 ? section : getPath(section, entry.settingsPath)
        return remoteProviderFactsOf(route, entry.displayName, profile)
      }
    }
    const section = this.mirror.namespace(PROVIDER_SETTINGS_NS)?.value as
      | { providers?: Record<string, unknown> }
      | undefined
    return remoteProviderFactsOf(route, route, section?.providers?.[route])
  }

  configGuide(): ProviderConfigGuide {
    // The wire carries no profile-file path; the UI states that manual-edit
    // guidance is unavailable on this backend instead of guessing one.
    return {}
  }

  async writeProfile(route: string, profile: Record<string, unknown>): Promise<void> {
    // The ONE profile-slot rule gates the write: the conventional
    // llm-pi-ai `providers.<route>` slot, for a valid non-builtin route.
    if (!canProvisionKeylessProfile(PROVIDER_SETTINGS_NS, ['providers', route], route)) {
      throw new Error('invalid provider route')
    }
    // The create is CONDITIONAL (the same rule the Direct adapter applies):
    // ONE CURRENT read decides both the route's absence and the revision the
    // write is checked against. A profile configured in between is refused by
    // the Host's revision guard instead of being overwritten.
    await this.mirror.ensureCurrent()
    const descriptor = this.mirror.namespace(PROVIDER_SETTINGS_NS)
    if (getPath(descriptor?.value, ['providers', route]) !== undefined) {
      throw new Error(`provider route "${route}" already exists`)
    }
    await this.mirror.mutate(PROVIDER_SETTINGS_NS, [
      { op: 'set', path: ['providers', route], value: profile },
    ], descriptor?.revision)
  }

  async writeKeylessProfile(route: string): Promise<{ kind: 'written' } | { kind: 'skipped'; reason: string }> {
    if (route === 'deepseek-official') {
      // The builtin has no provider-profile slot; refuse EXPLICITLY before
      // any path resolution (the same reason string as Direct).
      return { kind: 'skipped', reason: 'the deepseek official builtin has no provider-profile slot' }
    }
    if (!PROVIDER_ROUTE_PATTERN.test(route)) throw new Error('invalid provider route')
    // Refresh first so the route's location is resolved from the CURRENT
    // directory, never a stale one.
    await this.mirror.ensureCurrent()
    const directory = this.mirror.providers()
    if (directory === undefined) {
      // The directory is not mirrored (its read degraded): the conventional
      // llm-pi-ai slot applies, exactly like Direct's settings-only fallback.
      // ONE current read: the route's profile presence AND the revision the
      // write is checked against. A profile that appeared in the meantime is
      // NOT overwritten — the write is skipped and the caller re-reads.
      const descriptor = this.mirror.namespace(PROVIDER_SETTINGS_NS)
      if (getPath(descriptor?.value, ['providers', route]) !== undefined) {
        return { kind: 'skipped', reason: `provider route "${route}" already has a profile` }
      }
      await this.mirror.mutate(PROVIDER_SETTINGS_NS, [
        { op: 'set', path: ['providers', route], value: {} },
      ], descriptor?.revision)
      return { kind: 'written' }
    }
    const entry = directory.find(candidate => candidate.provider === route)
    if (entry === undefined) {
      // A directory race between the catalog read and the authorization
      // completion must never fall back to a guessed slot — report the skip.
      return { kind: 'skipped', reason: `no configurable-provider entry for ${route}` }
    }
    const path = [...entry.settingsPath]
    // The directory metadata is validated against the SAME adapter-owned rule
    // the option flag uses: a hostile/malformed entry can never redirect the
    // write to an arbitrary namespace or path.
    if (!canProvisionKeylessProfile(entry.settingsNs, path, route)) {
      return { kind: 'skipped', reason: `hostile or malformed directory entry for ${route}` }
    }
    // ONE current read (see the conventional slot above): the write never
    // overwrites a profile that exists now, and the revision fences a
    // concurrent change between the check and the write.
    const descriptor = this.mirror.namespace(entry.settingsNs)
    if (getPath(descriptor?.value, path) !== undefined) {
      return { kind: 'skipped', reason: `provider route "${route}" already has a profile` }
    }
    await this.mirror.mutate(entry.settingsNs, [
      { op: 'set', path, value: {} },
    ], descriptor?.revision)
    return { kind: 'written' }
  }
}

/** Detached provider facts for the Remote Models detail (the same semantic
 * projection as Direct's adapter). */
function remoteProviderFactsOf(route: string, fallbackLabel: string, profile: unknown): ProviderProfileFacts {
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) {
    return { route, configured: profile !== undefined, displayName: fallbackLabel, models: [] }
  }
  const record = profile as Record<string, unknown>
  const models = Array.isArray(record.models)
    ? record.models.flatMap(entry => {
        if (typeof entry === 'string') return [entry]
        if (typeof entry === 'object' && entry !== null && typeof (entry as { id?: unknown }).id === 'string') {
          return [(entry as { id: string }).id]
        }
        return []
      })
    : []
  return {
    route,
    configured: true,
    ...(typeof record.api === 'string' && record.api !== '' ? { api: record.api } : {}),
    ...(typeof record.baseURL === 'string' && record.baseURL !== '' ? { baseURL: record.baseURL } : {}),
    displayName: typeof record.displayName === 'string' && record.displayName !== '' ? record.displayName : fallbackLabel,
    models,
    ...(typeof record.apiKeyEnv === 'string' && record.apiKeyEnv !== '' ? { apiKeyEnv: record.apiKeyEnv } : {}),
  }
}
