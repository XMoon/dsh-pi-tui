/**
 * The owner-only exact Fetch route carrying the Host's remote identity.
 *
 * It exists so the new Web CLI (and later the remote Client) can verify the
 * same instance and learn the frozen advertised base URL without any local
 * path, PID or kernel identity field. The old `/api/pi-tui.local-host` echo
 * stays untouched.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote-process/local-remote-host-route
 */

import { LOCAL_PROTOCOL } from './local-scope.ts'
import { parsePublicUrl } from '../../runtime/remote/network-policy.ts'

/** The one owner-only Host remote-identity route. */
export const LOCAL_REMOTE_HOST_ROUTE = '/api/pi-tui.remote-host'

/** The supported host OS values the wire carries (never a local path). */
export type LocalRemoteHostPlatform = 'linux' | 'darwin' | 'win32'

/** The narrow cross-host identity DTO (zero local path, PID or kernel identity). */
export interface LocalRemoteHostIdentity {
  readonly schema: 1
  readonly protocol: typeof LOCAL_PROTOCOL
  readonly instanceId: string
  readonly bundleVersion: string
  readonly dshVersion: string
  readonly buildId: string
  readonly hostPlatform: LocalRemoteHostPlatform
  readonly advertisedBaseUrl: string
}

/** The opt-in schema-2 identity adds only the true authenticated Host scope id. */
export interface LocalRemoteHostIdentityV2 {
  readonly schema: 2
  readonly protocol: typeof LOCAL_PROTOCOL
  readonly instanceId: string
  readonly bundleVersion: string
  readonly dshVersion: string
  readonly buildId: string
  readonly hostPlatform: LocalRemoteHostPlatform
  readonly advertisedBaseUrl: string
  readonly scopeId: string
}

/** The two strict remote identity reply shapes a Client may consume. */
export type RemoteHostIdentity = LocalRemoteHostIdentity | LocalRemoteHostIdentityV2

const REMOTE_HOST_KEYS = [
  'schema', 'protocol', 'instanceId', 'bundleVersion', 'dshVersion',
  'buildId', 'hostPlatform', 'advertisedBaseUrl',
] as const

const REMOTE_HOST_V2_KEYS = [...REMOTE_HOST_KEYS, 'scopeId'] as const
const SCOPE_ID_PATTERN = /^[0-9a-f]{64}$/u

/** Map the current Node platform to the narrow wire vocabulary. */
export function hostPlatformOf(platform: NodeJS.Platform): LocalRemoteHostPlatform {
  if (platform === 'linux' || platform === 'darwin' || platform === 'win32') return platform
  throw new Error(`local remote host: unsupported host platform ${JSON.stringify(platform)}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRemoteHostFields(
  value: unknown,
  expectedSchema: 1 | 2,
  keys: readonly string[],
): {
  readonly protocol: typeof LOCAL_PROTOCOL
  readonly instanceId: string
  readonly bundleVersion: string
  readonly dshVersion: string
  readonly buildId: string
  readonly hostPlatform: LocalRemoteHostPlatform
  readonly advertisedBaseUrl: string
} {
  if (!isRecord(value)) throw new TypeError('local remote host: the reply must be an object')
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError('local remote host: unexpected reply shape')
  }
  if (
    value.schema !== expectedSchema
    || value.protocol !== LOCAL_PROTOCOL
    || typeof value.instanceId !== 'string' || value.instanceId === ''
    || typeof value.bundleVersion !== 'string' || value.bundleVersion === ''
    || typeof value.dshVersion !== 'string' || value.dshVersion === ''
    || typeof value.buildId !== 'string' || value.buildId === ''
    || (value.hostPlatform !== 'linux' && value.hostPlatform !== 'darwin' && value.hostPlatform !== 'win32')
    || typeof value.advertisedBaseUrl !== 'string'
  ) {
    throw new TypeError('local remote host: malformed reply field')
  }
  let advertised: URL
  try {
    advertised = parsePublicUrl(value.advertisedBaseUrl)
  } catch {
    throw new TypeError('local remote host: advertisedBaseUrl is not a canonical public URL')
  }
  if (advertised.href !== value.advertisedBaseUrl) {
    throw new TypeError('local remote host: advertisedBaseUrl must be canonical')
  }
  return {
    protocol: LOCAL_PROTOCOL,
    instanceId: value.instanceId,
    bundleVersion: value.bundleVersion,
    dshVersion: value.dshVersion,
    buildId: value.buildId,
    hostPlatform: value.hostPlatform,
    advertisedBaseUrl: value.advertisedBaseUrl,
  }
}

/** Parse one strict remote-host identity response body. */
export function parseLocalRemoteHostIdentity(value: unknown): LocalRemoteHostIdentity {
  const fields = parseRemoteHostFields(value, 1, REMOTE_HOST_KEYS)
  return {
    schema: 1,
    ...fields,
  }
}

/** Parse one strict schema-2 remote-host identity response body. */
export function parseLocalRemoteHostIdentityV2(value: unknown): LocalRemoteHostIdentityV2 {
  const fields = parseRemoteHostFields(value, 2, REMOTE_HOST_V2_KEYS)
  const scopeId = (value as Record<string, unknown>).scopeId
  if (typeof scopeId !== 'string' || !SCOPE_ID_PATTERN.test(scopeId)) {
    throw new TypeError('local remote host: scopeId must be 64 lowercase hex characters')
  }
  return {
    schema: 2,
    ...fields,
    scopeId,
  }
}

const IDENTITY_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const

/** Build the route's exact Fetch handler for one frozen Host identity. */
export function createLocalRemoteHostHandler(
  identity: LocalRemoteHostIdentity,
  scopeId: string,
): (request: Request) => Promise<Response> {
  const schema1 = Object.freeze(parseLocalRemoteHostIdentity(identity))
  const schema2 = Object.freeze(parseLocalRemoteHostIdentityV2({
    schema: 2,
    protocol: schema1.protocol,
    instanceId: schema1.instanceId,
    bundleVersion: schema1.bundleVersion,
    dshVersion: schema1.dshVersion,
    buildId: schema1.buildId,
    hostPlatform: schema1.hostPlatform,
    advertisedBaseUrl: schema1.advertisedBaseUrl,
    scopeId,
  }))
  return async (request: Request) => {
    const selectors = new URL(request.url).searchParams.getAll('schema')
    if (selectors.length === 0) {
      return Response.json(schema1, { headers: IDENTITY_HEADERS })
    }
    if (selectors.length === 1 && selectors[0] === '1') {
      return Response.json(schema1, { headers: IDENTITY_HEADERS })
    }
    if (selectors.length === 1 && selectors[0] === '2') {
      return Response.json(schema2, { headers: IDENTITY_HEADERS })
    }
    return new Response(null, { status: 400, headers: SECURITY_HEADERS })
  }
}
