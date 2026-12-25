/**
 * Daemon Host port policy and the one lightweight default-port probe.
 *
 * The durable policy is the `pi-tui-web-preferences.port` field. A managed
 * cold start resolves it from the official composed patch stack, probes only
 * the product default once when the policy is `auto`, and freezes the chosen
 * number into the existing Host-only overlay. An existing advanced
 * `webserver` configuration always wins and keeps its official behavior.
 *
 * @module app/remote-process/local-host-port
 */

import { createServer } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import {
  assertConcreteBindHost,
  assertTrustedAuthority,
  parsePublicUrl,
} from '../../runtime/remote/network-policy.ts'

/** The product's preferred loopback port, distinct from official `dsh web` 3080. */
export const DEFAULT_HOST_PORT = 3081
/** The durable preference row id / Settings namespace. */
export const HOST_PORT_PREFERENCE_ID = 'pi-tui-web-preferences'
/** The official Host webserver row id. */
export const WEBSERVER_ID = 'webserver'
/** The shipped official Host webserver package. */
export const WEBSERVER_PACKAGE = '@deepseek-ai/dsh-host-webserver'
/** The shipped base webserver raw config. */
export const BASE_WEBSERVER_CONFIG = Object.freeze({ host: '127.0.0.1', port: 0 })
/** The literal auto policy. */
export const AUTO_HOST_PORT_POLICY = 'auto'
/** The default bind host used when the preference does not declare one. */
export const DEFAULT_HOST_BIND_HOST = '127.0.0.1'

/** The next-cold-start Host HTTP port policy stored in the preference row. */
export type HostPortPolicy = 'auto' | number

/** A safe configuration failure for CLI and Host diagnostics. */
export class HostPortConfigurationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostPortConfigurationError'
  }
}

const INVALID_PORT_MESSAGE = 'invalid pi-tui-web-preferences.port; expected "auto" or an integer from 0 to 65535'
const MISSING_WEBSERVER_MESSAGE = 'the profile does not have exactly one webserver entry'
const MISSING_PREFERENCE_MESSAGE = 'the profile does not have exactly one pi-tui-web-preferences entry'
const INVALID_PREFERENCE_MESSAGE = 'pi-tui-web-preferences.config must be a mapping'
const INVALID_BIND_HOST_MESSAGE = 'invalid pi-tui-web-preferences.bindHost'
const INVALID_PUBLIC_URL_MESSAGE = 'invalid pi-tui-web-preferences.publicUrl'
const INVALID_TRUSTED_HOSTS_MESSAGE = 'invalid pi-tui-web-preferences.trustedHosts'

/** One structural raw patch row parsed by the official app-boot reader. */
export type RawStoreRow = Record<string, unknown>

/** Resolved next-cold-start policy with the raw preference config used for edits. */
export type HostPortStackResolution =
  | {
      readonly kind: 'policy'
      readonly policy: HostPortPolicy
      readonly rawConfig: RawStoreRow | undefined
      readonly preferenceName: string
    }
  | { readonly kind: 'overridden' }

/** The orthogonal listen-axis resolution of the Host network policy. */
export type HostNetworkListenResolution =
  | { readonly kind: 'policy'; readonly bindHost: string; readonly port: HostPortPolicy }
  | { readonly kind: 'overridden' }

/** The two-axis Host network policy: listen (overridable) + advertised/trust (always effective). */
export interface HostNetworkStackResolution {
  readonly listen: HostNetworkListenResolution
  readonly publicUrl: string
  readonly trustedHosts: readonly string[]
}

/** True for a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True for the official `!!js` expression node shape. */
export function isJsConfigExpression(value: unknown): boolean {
  return typeof value === 'object' && value !== null
    && typeof (value as { readonly __jsExpr?: unknown }).__jsExpr === 'string'
}

/** Format one valid policy for the CLI's single-line stdout value. */
export function formatHostPortPolicy(policy: HostPortPolicy): string {
  return policy === AUTO_HOST_PORT_POLICY ? AUTO_HOST_PORT_POLICY : String(policy)
}

/** Match the official ConfigEditor/config-replacement criterion for one row. */
function ownsConfigOverride(patch: unknown, id: string, expectedName: string | undefined): patch is RawStoreRow {
  if (!isRecord(patch)) return false
  if (patch.id !== id || patch.insert !== undefined || !Object.hasOwn(patch, 'config')) return false
  return !patch.name || expectedName === undefined || patch.name === expectedName
}

/** True when any patch in the effective stack owns `webserver`'s config. */
export function hasWebserverConfigOverride(patches: readonly unknown[]): boolean {
  return patches.some(patch => ownsConfigOverride(patch, WEBSERVER_ID, WEBSERVER_PACKAGE))
}

/** True when one installed bundle layer carries an advanced webserver definition or config. */
export function bundleLayerOverridesWebserver(patches: readonly unknown[]): boolean {
  for (const patch of patches) {
    if (ownsConfigOverride(patch, WEBSERVER_ID, WEBSERVER_PACKAGE)) return true
    if (!isRecord(patch) || !Array.isArray(patch.insert)) continue
    for (const row of patch.insert) {
      if (!isRecord(row) || row.id !== WEBSERVER_ID) continue
      if (row.name !== WEBSERVER_PACKAGE || !isDeepStrictEqual(row.config, BASE_WEBSERVER_CONFIG)) return true
    }
  }
  return false
}

/** True when a patch in one raw layer owns the preference row's config. */
export function layerOverridesPreferenceConfig(
  patches: readonly unknown[],
  preferenceName: string,
): boolean {
  return patches.some(patch => ownsConfigOverride(patch, HOST_PORT_PREFERENCE_ID, preferenceName))
}

/** True when a raw patch can affect the webserver row's configuration or identity. */
export function patchAffectsWebserver(patch: unknown): boolean {
  if (!isRecord(patch)) return false
  if (patch.id === WEBSERVER_ID && (Object.hasOwn(patch, 'config') || patch.insert !== undefined)) return true
  return Array.isArray(patch.insert)
    && patch.insert.some(row => isRecord(row) && row.id === WEBSERVER_ID)
}

function rowId(row: unknown): unknown {
  return isRecord(row) ? row.id : undefined
}

/**
 * True when the effective stack delegates webserver configuration to an
 * existing advanced override, so managed port policy must not write through it.
 */
export function hostPortStackOverridden(
  patches: readonly unknown[],
  rows: readonly unknown[],
): boolean {
  const webservers = rows.filter(row => rowId(row) === WEBSERVER_ID)
  if (webservers.length !== 1) throw new HostPortConfigurationError(MISSING_WEBSERVER_MESSAGE)
  const webserver = webservers[0]
  if (!isRecord(webserver)) throw new HostPortConfigurationError(MISSING_WEBSERVER_MESSAGE)
  return hasWebserverConfigOverride(patches)
    || webserver.name !== WEBSERVER_PACKAGE
    || !isDeepStrictEqual(webserver.config, BASE_WEBSERVER_CONFIG)
}

/** Locate the preference row's raw config without evaluating a requested port. */
export function readPreferenceConfigForEdit(rows: readonly unknown[]): {
  readonly rawConfig: RawStoreRow | undefined
  readonly preferenceName: string
} {
  const preferences = rows.filter(row => rowId(row) === HOST_PORT_PREFERENCE_ID)
  if (preferences.length !== 1) throw new HostPortConfigurationError(MISSING_PREFERENCE_MESSAGE)
  const preference = preferences[0]
  if (!isRecord(preference)) throw new HostPortConfigurationError(MISSING_PREFERENCE_MESSAGE)
  const preferenceName = typeof preference.name === 'string' ? preference.name : ''
  const rawConfig = preference.config
  if (rawConfig === undefined) return { rawConfig: undefined, preferenceName }
  if (!isRecord(rawConfig)) throw new HostPortConfigurationError(INVALID_PREFERENCE_MESSAGE)
  return { rawConfig, preferenceName }
}

/**
 * Resolve the effective raw stack. Existing advanced webserver configuration
 * takes precedence; otherwise the preference row's literal `port` field is the
 * next-start policy. Expression-valued ports and invalid values are rejected.
 */
export function analyzeHostPortStack(
  patches: readonly unknown[],
  rows: readonly unknown[],
): HostPortStackResolution {
  if (hostPortStackOverridden(patches, rows)) return { kind: 'overridden' }
  const { rawConfig, preferenceName } = readPreferenceConfigForEdit(rows)
  const base = { kind: 'policy' as const, preferenceName }
  if (rawConfig === undefined || isJsConfigExpression(rawConfig)) {
    return { ...base, policy: AUTO_HOST_PORT_POLICY, rawConfig }
  }
  if (!Object.hasOwn(rawConfig, 'port') || rawConfig.port === undefined) {
    return { ...base, policy: AUTO_HOST_PORT_POLICY, rawConfig }
  }
  const policy = rawConfig.port
  if (policy === AUTO_HOST_PORT_POLICY) return { ...base, policy, rawConfig }
  if (typeof policy === 'number' && Number.isInteger(policy) && policy >= 0 && policy <= 65535) {
    return { ...base, policy, rawConfig }
  }
  throw new HostPortConfigurationError(INVALID_PORT_MESSAGE)
}

/** Read the validated port policy from one raw preference mapping. */
function readHostPortPolicy(rawConfig: RawStoreRow | undefined): HostPortPolicy {
  if (rawConfig === undefined || isJsConfigExpression(rawConfig)) return AUTO_HOST_PORT_POLICY
  if (!Object.hasOwn(rawConfig, 'port') || rawConfig.port === undefined) return AUTO_HOST_PORT_POLICY
  const policy = rawConfig.port
  if (policy === AUTO_HOST_PORT_POLICY) return policy
  if (typeof policy === 'number' && Number.isInteger(policy) && policy >= 0 && policy <= 65535) return policy
  throw new HostPortConfigurationError(INVALID_PORT_MESSAGE)
}

/** Read and validate the concrete bind host from one raw preference mapping. */
function readHostBindHost(rawConfig: RawStoreRow | undefined): string {
  if (rawConfig === undefined || isJsConfigExpression(rawConfig)) return DEFAULT_HOST_BIND_HOST
  if (!Object.hasOwn(rawConfig, 'bindHost') || rawConfig.bindHost === undefined) return DEFAULT_HOST_BIND_HOST
  const bindHost = rawConfig.bindHost
  if (typeof bindHost !== 'string') throw new HostPortConfigurationError(INVALID_BIND_HOST_MESSAGE)
  try {
    assertConcreteBindHost(bindHost, INVALID_BIND_HOST_MESSAGE)
  } catch (error) {
    throw new HostPortConfigurationError(error instanceof Error ? error.message : INVALID_BIND_HOST_MESSAGE)
  }
  return bindHost
}

/** Read and validate the advertised public URL (normalized to a trailing slash). */
function readHostPublicUrl(rawConfig: RawStoreRow | undefined): string {
  if (rawConfig === undefined || isJsConfigExpression(rawConfig)) return ''
  if (!Object.hasOwn(rawConfig, 'publicUrl') || rawConfig.publicUrl === undefined) return ''
  const value = rawConfig.publicUrl
  if (typeof value !== 'string') throw new HostPortConfigurationError(INVALID_PUBLIC_URL_MESSAGE)
  if (value === '') return ''
  try {
    return parsePublicUrl(value, INVALID_PUBLIC_URL_MESSAGE).href
  } catch (error) {
    throw new HostPortConfigurationError(error instanceof Error ? error.message : INVALID_PUBLIC_URL_MESSAGE)
  }
}

/** Read and validate the extra trusted host authorities (verbatim canonical entries). */
function readHostTrustedHosts(rawConfig: RawStoreRow | undefined): readonly string[] {
  if (rawConfig === undefined || isJsConfigExpression(rawConfig)) return []
  if (!Object.hasOwn(rawConfig, 'trustedHosts') || rawConfig.trustedHosts === undefined) return []
  const value = rawConfig.trustedHosts
  if (!Array.isArray(value)) throw new HostPortConfigurationError(INVALID_TRUSTED_HOSTS_MESSAGE)
  return value.map((entry) => {
    if (typeof entry !== 'string') {
      throw new HostPortConfigurationError(`${INVALID_TRUSTED_HOSTS_MESSAGE}: entries must be bare host[:port] strings`)
    }
    try {
      assertTrustedAuthority(entry)
    } catch {
      throw new HostPortConfigurationError(
        `${INVALID_TRUSTED_HOSTS_MESSAGE}: ${JSON.stringify(entry)} is not a bare host[:port] authority`,
      )
    }
    return entry
  })
}

/**
 * Resolve the TWO orthogonal Host network axes from the effective raw stack.
 *
 * The listen axis follows the existing advanced-`webserver` override rule; the
 * advertised/trust axis (`publicUrl`, `trustedHosts`) stays effective even
 * when the listener is overridden. Both are validated fail-closed here; the
 * independent `daemon port` read keeps using {@link analyzeHostPortStack} so a
 * bad network field never blocks it.
 */
export function analyzeHostNetworkStack(
  patches: readonly unknown[],
  rows: readonly unknown[],
): HostNetworkStackResolution {
  const { rawConfig } = readPreferenceConfigForEdit(rows)
  const overridden = hostPortStackOverridden(patches, rows)
  const listen: HostNetworkListenResolution = overridden
    ? { kind: 'overridden' }
    : { kind: 'policy', bindHost: readHostBindHost(rawConfig), port: readHostPortPolicy(rawConfig) }
  return {
    listen,
    publicUrl: readHostPublicUrl(rawConfig),
    trustedHosts: readHostTrustedHosts(rawConfig),
  }
}

/** True when an error means the preferred default port is unavailable for auto fallback. */
export function isPreferredPortProbeFallback(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (!isRecord(error)) return false
  if (error.code === 'EADDRINUSE') return true
  return platform === 'win32' && error.code === 'EACCES'
}

/**
 * Bind and immediately close the preferred loopback port once. A successful
 * close proves the port can be selected; only the documented unavailable
 * errno values resolve `false`, while every other failure rejects.
 */
export async function probePreferredHostPort(
  port: number = DEFAULT_HOST_PORT,
  bindHost: string = DEFAULT_HOST_BIND_HOST,
): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    const server = createServer()
    let listening = false
    let settled = false
    const onError = (error: unknown): void => {
      if (settled) return
      settled = true
      server.off('listening', onListening)
      server.off('error', onError)
      if (!listening && isPreferredPortProbeFallback(error)) resolve(false)
      else reject(error)
    }
    const onListening = (): void => {
      listening = true
      server.close(error => {
        if (settled) return
        settled = true
        server.off('error', onError)
        if (error !== undefined) reject(error)
        else resolve(true)
      })
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, bindHost)
  })
}

/** Choose one concrete numeric port for this Host cold start. */
export async function selectHostStartupPort(
  policy: HostPortPolicy,
  probe?: (port: number) => Promise<boolean>,
  bindHost: string = DEFAULT_HOST_BIND_HOST,
): Promise<{ readonly port: number; readonly fallback: boolean }> {
  if (policy !== AUTO_HOST_PORT_POLICY) return { port: policy, fallback: false }
  const available = await (probe ?? ((port: number) => probePreferredHostPort(port, bindHost)))(DEFAULT_HOST_PORT)
  return available
    ? { port: DEFAULT_HOST_PORT, fallback: false }
    : { port: 0, fallback: true }
}

/** Minimal official StartupError entry shape used for bind diagnosis. */
interface StartupErrorEntry {
  readonly id?: unknown
  readonly module?: unknown
  readonly outcome?: unknown
}

/** Minimal official StartupError shape used for bind diagnosis. */
export interface StartupErrorLike extends Error {
  readonly entries?: readonly StartupErrorEntry[]
}

/** Constructor type for the installed official StartupError class. */
export type StartupErrorConstructor = new (...args: never[]) => StartupErrorLike

/**
 * Read the official entry-proven webserver bind errno. Only a direct
 * StartupError or the official runProfile cleanup AggregateError wrapper is
 * inspected; arbitrary nested error trees and message text are never parsed.
 */
export function webserverBindFailure(
  error: unknown,
  StartupError: StartupErrorConstructor,
): 'EADDRINUSE' | 'EACCES' | 'EADDRNOTAVAIL' | undefined {
  const candidates: StartupErrorLike[] = []
  if (error instanceof StartupError) candidates.push(error)
  else if (error instanceof AggregateError) {
    for (const member of error.errors) {
      if (member instanceof StartupError) candidates.push(member)
    }
  }
  for (const candidate of candidates) {
    if (!Array.isArray(candidate.entries)) continue
    for (const entry of candidate.entries) {
      if (entry.id !== WEBSERVER_ID || entry.module !== WEBSERVER_PACKAGE) continue
      if (!isRecord(entry.outcome) || entry.outcome.kind !== 'failed') continue
      const failure = entry.outcome.error
      if (isRecord(failure) && (failure.code === 'EADDRINUSE' || failure.code === 'EACCES' || failure.code === 'EADDRNOTAVAIL')) {
        return failure.code as 'EADDRINUSE' | 'EACCES' | 'EADDRNOTAVAIL'
      }
    }
  }
  return undefined
}
