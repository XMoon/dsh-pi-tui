/**
 * The private `piTuiRemoteAccess` Host contract: the runtime network status
 * and the process login-link provider.
 *
 * ```text
 * getStatus()                       -> PiTuiRemoteAccessStatus (no token)
 * getLoginUrl(request?: {baseUrl?}) -> PiTuiRemoteAccessLoginUrl (token-carrying)
 * ```
 *
 * The login link is produced only by an explicit user action (Copy login link,
 * Headless `remote link`, or background renewal) and never enters a status
 * object, a log, a diagnostic or a trace. The service is owner-only and works
 * with `/web` OFF (zero Web SPA/UI rows mounted).
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-remote-access-contract
 */

import type {
  InvocationDescriptor,
  RemoteResult,
  TypertCodec,
} from '@deepseek-ai/dsh-typert-protocol'
import { parsePublicUrl, type RemoteReachability } from './network-policy.ts'

/** The npm package that owns the private Remote methods. */
export const PI_TUI_REMOTE_ACCESS_PACKAGE = '@xmoon76/dsh-pi-tui'

/** The wire namespace (and Host Cordis service key). */
export const PI_TUI_REMOTE_ACCESS_NAMESPACE = 'piTuiRemoteAccess'

/** The Host root-context service key carrying the frozen cold-start network facts. */
export const PI_TUI_HOST_NETWORK_FACTS = 'piTuiHostNetworkFacts'

/** The status method's stable endpoint identity. */
export const PI_TUI_REMOTE_ACCESS_GET_STATUS_ENDPOINT = '@xmoon76/dsh-pi-tui#piTuiRemoteAccess/getStatus'
/** The login-link method's stable endpoint identity. */
export const PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL_ENDPOINT = '@xmoon76/dsh-pi-tui#piTuiRemoteAccess/getLoginUrl'

/**
 * The frozen cold-start network facts attached to the Host root context by the
 * Host entry after the official webserver bound. `advertisedBaseUrl` is the
 * canonical URL a login must start from; `publicUrl` and `trustedHosts` are the
 * effective always-on advertised/trust axis (even with a webserver override).
 */
export interface PiTuiHostNetworkFacts {
  readonly publicUrl: string
  readonly trustedHosts: readonly string[]
  readonly webserverOverridden: boolean
  readonly advertisedBaseUrl: string
}

/** The current Host network/reachability status (no token, no URL query). */
export interface PiTuiRemoteAccessStatus {
  readonly bindHost: string
  readonly port: number
  readonly listenOrigin: string
  readonly publicUrl: string
  readonly trustedHosts: readonly string[]
  readonly advertisedBaseUrl: string
  readonly reachability: RemoteReachability
  readonly webserverOverridden: boolean
}

/** The optional request of `getLoginUrl`. The omitted baseUrl uses the frozen advertised base. */
export interface PiTuiRemoteAccessLoginUrlRequest {
  readonly baseUrl?: string
}

/** The token-carrying official login/renewal URL. */
export interface PiTuiRemoteAccessLoginUrl {
  readonly url: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertExactKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const keys = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!keys.has(key)) throw new TypeError(`${label}: unexpected field ${JSON.stringify(key)}`)
  }
}

const STATUS_KEYS = [
  'bindHost', 'port', 'listenOrigin', 'publicUrl', 'trustedHosts',
  'advertisedBaseUrl', 'reachability', 'webserverOverridden',
] as const

/** Validate and detach one wire status object. */
export function parsePiTuiRemoteAccessStatus(value: unknown): PiTuiRemoteAccessStatus {
  if (!isRecord(value)) throw new TypeError('piTuiRemoteAccess: the status result must be an object')
  assertExactKeys(value, STATUS_KEYS, 'piTuiRemoteAccess status')
  const {
    bindHost, port, listenOrigin, publicUrl, trustedHosts, advertisedBaseUrl, reachability, webserverOverridden,
  } = value
  if (typeof bindHost !== 'string' || bindHost === '') throw new TypeError('piTuiRemoteAccess: invalid bindHost')
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('piTuiRemoteAccess: invalid port')
  }
  if (typeof listenOrigin !== 'string' || listenOrigin === '') throw new TypeError('piTuiRemoteAccess: invalid listenOrigin')
  if (typeof publicUrl !== 'string') throw new TypeError('piTuiRemoteAccess: invalid publicUrl')
  if (!Array.isArray(trustedHosts) || trustedHosts.some(entry => typeof entry !== 'string')) {
    throw new TypeError('piTuiRemoteAccess: invalid trustedHosts')
  }
  if (typeof advertisedBaseUrl !== 'string' || advertisedBaseUrl === '') {
    throw new TypeError('piTuiRemoteAccess: invalid advertisedBaseUrl')
  }
  try {
    const parsed = parsePublicUrl(advertisedBaseUrl)
    if (parsed.href !== advertisedBaseUrl || parsed.search !== '' || parsed.hash !== '') {
      throw new TypeError('piTuiRemoteAccess: advertisedBaseUrl must be canonical and carry no query')
    }
  } catch (error) {
    if (error instanceof TypeError) throw error
    throw new TypeError('piTuiRemoteAccess: invalid advertisedBaseUrl')
  }
  if (reachability !== 'local-only' && reachability !== 'lan-direct' && reachability !== 'public-url') {
    throw new TypeError('piTuiRemoteAccess: invalid reachability')
  }
  if (typeof webserverOverridden !== 'boolean') throw new TypeError('piTuiRemoteAccess: invalid webserverOverridden')
  return {
    bindHost,
    port,
    listenOrigin,
    publicUrl,
    trustedHosts: [...trustedHosts],
    advertisedBaseUrl,
    reachability,
    webserverOverridden,
  }
}

/** Validate and detach one login-link request. */
export function parsePiTuiRemoteAccessLoginUrlRequest(value: unknown): PiTuiRemoteAccessLoginUrlRequest {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new TypeError('piTuiRemoteAccess: the getLoginUrl request must be an object')
  assertExactKeys(value, ['baseUrl'], 'piTuiRemoteAccess getLoginUrl request')
  if (value.baseUrl === undefined) return {}
  if (typeof value.baseUrl !== 'string' || value.baseUrl === '') {
    throw new TypeError('piTuiRemoteAccess: baseUrl must be a non-empty string')
  }
  return { baseUrl: value.baseUrl }
}

/** Validate and detach one token-carrying login-link result. */
export function parsePiTuiRemoteAccessLoginUrl(value: unknown): PiTuiRemoteAccessLoginUrl {
  if (!isRecord(value)) throw new TypeError('piTuiRemoteAccess: the login URL result must be an object')
  assertExactKeys(value, ['url'], 'piTuiRemoteAccess login URL')
  if (typeof value.url !== 'string' || value.url === '') {
    throw new TypeError('piTuiRemoteAccess: the login URL must be a non-empty string')
  }
  let parsed: URL
  try {
    parsed = new URL(value.url)
  } catch {
    throw new TypeError('piTuiRemoteAccess: the login URL must be an absolute URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('piTuiRemoteAccess: the login URL must be an http(s) URL')
  }
  return { url: value.url }
}

const STATUS_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: '@xmoon76/dsh-pi-tui#piTuiRemoteAccess:status',
  create: () => ({ parse: parsePiTuiRemoteAccessStatus }),
  decode: parsePiTuiRemoteAccessStatus,
}

const LOGIN_URL_REQUEST_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: '@xmoon76/dsh-pi-tui#piTuiRemoteAccess:loginRequest',
  create: () => ({ parse: parsePiTuiRemoteAccessLoginUrlRequest }),
  decode: parsePiTuiRemoteAccessLoginUrlRequest,
}

const LOGIN_URL_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: '@xmoon76/dsh-pi-tui#piTuiRemoteAccess:loginUrl',
  create: () => ({ parse: parsePiTuiRemoteAccessLoginUrl }),
  decode: parsePiTuiRemoteAccessLoginUrl,
}

/** The status invocation both contributions derive from. */
export const PI_TUI_REMOTE_ACCESS_GET_STATUS: InvocationDescriptor = {
  id: PI_TUI_REMOTE_ACCESS_GET_STATUS_ENDPOINT,
  service: PI_TUI_REMOTE_ACCESS_NAMESPACE,
  namespace: PI_TUI_REMOTE_ACCESS_NAMESPACE,
  method: 'getStatus',
  invocation: { kind: 'direct' },
  parameters: [],
  result: STATUS_CODEC,
}

/** The login-link invocation both contributions derive from. */
export const PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL: InvocationDescriptor = {
  id: PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL_ENDPOINT,
  service: PI_TUI_REMOTE_ACCESS_NAMESPACE,
  namespace: PI_TUI_REMOTE_ACCESS_NAMESPACE,
  method: 'getLoginUrl',
  invocation: { kind: 'direct' },
  parameters: [
    {
      name: 'request',
      wire: 'request',
      source: 'json',
      acceptsUndefined: true,
      codec: LOGIN_URL_REQUEST_CODEC,
    },
  ],
  result: LOGIN_URL_CODEC,
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    'piTuiRemoteAccess/getStatus': () => Promise<RemoteResult<PiTuiRemoteAccessStatus>>
    'piTuiRemoteAccess/getLoginUrl': (
      request?: PiTuiRemoteAccessLoginUrlRequest,
    ) => Promise<RemoteResult<PiTuiRemoteAccessLoginUrl>>
  }

  interface TypertRemoteNamespaceMap {
    'piTuiRemoteAccess': {
      getStatus: () => Promise<RemoteResult<PiTuiRemoteAccessStatus>>
      getLoginUrl: (
        request?: PiTuiRemoteAccessLoginUrlRequest,
      ) => Promise<RemoteResult<PiTuiRemoteAccessLoginUrl>>
    }
  }
}
