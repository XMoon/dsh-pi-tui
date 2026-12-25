/**
 * Host network policy validation and normalization.
 *
 * The persisted `pi-tui-web-preferences` schema only declares plain JSON field
 * types (`.volatile()`), so this module is the ONE semantic validation
 * boundary: a malformed persisted policy fails the Host cold start closed
 * without preventing the independent `daemon port` read. It also owns the
 * advertised-base derivation shared by the Host runtime and Web CLI.
 *
 * The public-URL and trusted-authority gates are 1:1 copies of the official
 * upstream implementations so a host that passes this validation satisfies the
 * official WebServer/Connection fences unchanged.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/network-policy
 */

import { isIP } from 'node:net'

/** The default next-cold-start Host bind address (preserves the old loopback contract). */
export const DEFAULT_HOST_BIND_HOST = '127.0.0.1'

/** One parsed concrete IP literal. */
interface ParsedAddress {
  readonly family: 4 | 6
  readonly loopback: boolean
  readonly wildcard: boolean
  readonly hasZone: boolean
}

/** Expand one canonical IPv6 hostname (no brackets) to its eight 16-bit words. */
function expandIpv6Words(hostname: string): readonly number[] | undefined {
  const halves = hostname.split('::')
  if (halves.length > 2) return undefined
  const parse = (part: string): readonly number[] => part === ''
    ? []
    : part.split(':').map(group => Number.parseInt(group, 16))
  const head = parse(halves[0] ?? '')
  if (halves.length === 1) {
    if (head.length !== 8 || head.some(word => !Number.isInteger(word) || word < 0 || word > 0xffff)) return undefined
    return head
  }
  const tail = parse(halves[1] ?? '')
  const fill = 8 - head.length - tail.length
  if (fill < 1) return undefined
  const words = [...head, ...Array<number>(fill).fill(0), ...tail]
  if (words.some(word => !Number.isInteger(word) || word < 0 || word > 0xffff)) return undefined
  return words
}

/** Whether the six-word IPv6 value is IPv4-mapped (`::ffff:a.b.c.d`). */
function isIpv4Mapped(words: readonly number[]): boolean {
  return words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0xffff
}

/** Whether the six-word IPv6 value is the loopback address or a mapped loopback. */
function isLoopbackIpv6(words: readonly number[]): boolean {
  const pureLoopback = words.slice(0, 7).every(word => word === 0) && words[7] === 1
  return pureLoopback || (isIpv4Mapped(words) && (words[6] as number) >> 8 === 127)
}

/** Whether the six-word IPv6 value is the unspecified address or a mapped unspecified address. */
function isWildcardIpv6(words: readonly number[]): boolean {
  const pureWildcard = words.every(word => word === 0)
  return pureWildcard || (isIpv4Mapped(words) && words[6] === 0 && words[7] === 0)
}

/** Parse one concrete IPv4/IPv6 literal (an optional IPv6 interface zone is retained for the caller). */
function parseAddress(host: string): ParsedAddress | undefined {
  // Match upstream `webserver` (`isIP(host)` before zone stripping): Node's
  // isIP accepts an IPv6 zone only as part of the full host text, so a zoned
  // IPv4 literal or a zone containing invalid characters is refused here.
  if (isIP(host) === 0) return undefined
  const zoneAt = host.indexOf('%')
  if (zoneAt !== -1) {
    if (zoneAt === 0 || zoneAt === host.length - 1 || host.indexOf('%', zoneAt + 1) !== -1) return undefined
  }
  const bare = zoneAt === -1 ? host : host.slice(0, zoneAt)
  const family = isIP(bare)
  if (family === 4) {
    const octets = bare.split('.').map(Number)
    return {
      family: 4,
      loopback: octets[0] === 127,
      wildcard: octets.every(octet => octet === 0),
      hasZone: zoneAt !== -1,
    }
  }
  if (family !== 6) return undefined
  let hostname: string
  try {
    hostname = new URL(`http://[${bare}]/`).hostname
  } catch {
    return undefined
  }
  const words = expandIpv6Words(hostname.slice(1, -1))
  if (words === undefined) return undefined
  return {
    family: 6,
    loopback: isLoopbackIpv6(words),
    wildcard: isWildcardIpv6(words),
    hasZone: zoneAt !== -1,
  }
}

/**
 * True for a concrete non-wildcard IPv4/IPv6 bind literal. A non-loopback IPv6
 * interface zone is refused because no URL can express it (the official
 * WebServer's `bindUrlHost` has the same rule); a loopback zone is accepted.
 */
export function isConcreteBindHost(host: string): boolean {
  const parsed = parseAddress(host)
  if (parsed === undefined || parsed.wildcard) return false
  return !parsed.hasZone || parsed.loopback
}

/** Validate one concrete non-wildcard bind literal. */
export function assertConcreteBindHost(host: string, label = 'bindHost'): void {
  if (!isConcreteBindHost(host)) {
    throw new Error(`${label} must be a concrete non-wildcard IPv4 or IPv6 address literal`)
  }
}

/** Whether one bind literal names a loopback address (any 127/8 or IPv6 loopback). */
export function isLoopbackBindHost(host: string): boolean {
  return parseAddress(host)?.loopback === true
}

/**
 * Parse one canonical plaintext local bind origin (`http://<concrete ip>[:port]`).
 * The Host's HTTP listener is always plaintext; wildcard and non-canonical
 * origins are refused. Returns `undefined` when the origin is not admissible.
 */
export function parseLocalBindOrigin(origin: string): URL | undefined {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return undefined
  }
  if (
    url.protocol !== 'http:'
    || url.username !== ''
    || url.password !== ''
    || url.pathname !== '/'
    || url.search !== ''
    || url.hash !== ''
    || url.origin !== origin
    || (url.port !== '' && Number(url.port) < 1)
  ) return undefined
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  return isConcreteBindHost(host) ? url : undefined
}

/*
 * Official `@deepseek-ai/dsh-web-app` `parsePublicUrl` (1:1). Keep the exact
 * rejection rules and trailing-slash normalization so a URL accepted here is
 * accepted by the official `web-runtime` publicUrl consumer.
 */
export function parsePublicUrl(value: string, label = 'publicUrl'): URL {
  if (/[\u0000-\u0020\u007f]/u.test(value)) {
    throw new Error(`${label} must not contain ASCII whitespace or control characters`)
  }
  if (!/^https?:\/\//iu.test(value)) {
    throw new Error(`${label} must be an absolute http or https URL of the form http(s)://host[/prefix]`)
  }
  if (value.includes('?') || value.includes('#')) {
    throw new Error(`${label} must not include a query or fragment (? or #)`)
  }
  const [authority = ''] = value.slice(value.indexOf('://') + 3).split(/[/\\]/, 1)
  if (authority === '') {
    throw new Error(`${label} must name a host after http:// or https://`)
  }
  if (authority.includes('@')) {
    throw new Error(`${label} must not include credentials (a username or password before @, including an empty user)`)
  }
  const url = URL.parse(value)
  if (url === null) throw new Error(`${label} must be an absolute http or https URL`)
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

function parseAuthority(authority: string, scheme: 'http:' | 'https:' = 'http:'): URL | undefined {
  try {
    return new URL(`${scheme}//${authority}`)
  } catch {
    return undefined
  }
}

function canonicalAuthority(entry: string, entryUrl: URL): string {
  const port = entryUrl.port !== ''
    ? entryUrl.port
    : new URL(`${entryUrl.protocol === 'http:' ? 'https:' : 'http:'}//${entry}`).port
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

/**
 * Assert one configured `trustedHosts` entry is a bare authority (`host` or
 * `host:port`) in canonical form (1:1 with the official Connection gate).
 */
export function assertTrustedAuthority(entry: string): void {
  const entryUrl = parseAuthority(entry)
  if (entryUrl !== undefined && canonicalAuthority(entry, entryUrl) === entry.toLowerCase()) return
  throw new Error(`client-connection: trustedHosts entry ${JSON.stringify(entry)} is not a bare host[:port] authority`)
}

function isTrustedAuthority(hostUrl: URL, trustedHosts: readonly string[], protocol: 'http:' | 'https:'): boolean {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry, protocol)
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

function isBindAddressAuthority(hostUrl: URL, bindHost: string | undefined): boolean {
  if (bindHost === undefined) return false
  const zoneAt = bindHost.indexOf('%')
  const address = zoneAt === -1 ? bindHost : bindHost.slice(0, zoneAt)
  const bindUrl = parseAuthority(address.includes(':') ? `[${address}]` : address)
  return bindUrl !== undefined && bindUrl.hostname === hostUrl.hostname
}

/** The official loopback hostname predicate (WHATWG hostname form). */
export function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4
    && parts[0] === '127'
    && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** The network policy facts a trusted-base decision needs. */
export interface TrustedBasePolicy {
  readonly bindHost: string
  readonly trustedHosts: readonly string[]
}

/**
 * Whether a login/renewal base URL passes the official Host/Origin trust
 * policy: loopback, the listener's bind address (any port), or a declared
 * `trustedHosts` authority. `publicUrl` is never implicitly trusted.
 */
export function isTrustedBaseUrl(
  baseUrl: URL,
  policy: TrustedBasePolicy,
  protocol: 'http:' | 'https:',
): boolean {
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return false
  if (isLoopbackHostname(baseUrl.hostname)) return true
  if (isBindAddressAuthority(baseUrl, policy.bindHost)) return true
  return isTrustedAuthority(baseUrl, policy.trustedHosts, protocol)
}

/** The current Host reachability classification derived from the effective address policy. */
export type RemoteReachability = 'local-only' | 'lan-direct' | 'public-url'

/** Classify reachability from the effective public URL and bind address. */
export function resolveReachability(bindHost: string, publicUrl: string): RemoteReachability {
  if (publicUrl !== '') return 'public-url'
  return isLoopbackBindHost(bindHost) ? 'local-only' : 'lan-direct'
}

/**
 * Resolve the process's canonical advertised base URL: the configured
 * `publicUrl` when present, otherwise the Host's live bound HTTP origin.
 */
export function resolveAdvertisedBaseUrl(input: {
  readonly bindOrigin: string
  readonly publicUrl: string
}): string {
  if (input.publicUrl !== '') return parsePublicUrl(input.publicUrl).href
  const origin = parseLocalBindOrigin(input.bindOrigin)
  if (origin === undefined) {
    throw new Error('advertised base URL: the Host bind origin is not a canonical plaintext bind origin')
  }
  return `${origin.origin}/`
}

/** Input for the Q1 publicUrl/trustedHosts warning. */
export interface PublicUrlTrustWarningInput {
  readonly bindHost: string
  readonly publicUrl: string
  readonly trustedHosts: readonly string[]
  /** The LISTENER protocol, matching the official Host fence's protocol argument. */
  readonly protocol?: 'http:' | 'https:'
}

/**
 * Owner Q1: a configured `publicUrl` is never auto-added to `trustedHosts`.
 * When its authority is not otherwise trusted, return an explicit warning.
 */
export function publicUrlTrustWarning(input: PublicUrlTrustWarningInput): string | undefined {
  if (input.publicUrl === '') return undefined
  let url: URL
  try {
    url = parsePublicUrl(input.publicUrl)
  } catch {
    return undefined
  }
  if (isTrustedBaseUrl(url, input, input.protocol ?? 'http:')) return undefined
  return `publicUrl host ${url.host} is not trusted by loopback, bindHost or trustedHosts; add it to trustedHosts explicitly (publicUrl is never added automatically)`
}

/**
 * Owner Q2: with a LAN bind address, `port: 'auto'` may pick a different port
 * after a Host restart and invalidate browser login cookies bound to the old
 * origin; advise a fixed port.
 */
export function lanAutoPortAdvisory(input: {
  readonly bindHost: string
  readonly port: 'auto' | number
}): string | undefined {
  if (input.port !== 'auto' || isLoopbackBindHost(input.bindHost)) return undefined
  return 'LAN direct connections with port "auto" may change the Host port after a restart; set a fixed port to keep 30-day browser login cookies valid'
}
