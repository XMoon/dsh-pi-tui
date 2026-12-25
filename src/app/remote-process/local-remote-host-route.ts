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

const REMOTE_HOST_KEYS = [
  'schema', 'protocol', 'instanceId', 'bundleVersion', 'dshVersion',
  'buildId', 'hostPlatform', 'advertisedBaseUrl',
] as const

/** Map the current Node platform to the narrow wire vocabulary. */
export function hostPlatformOf(platform: NodeJS.Platform): LocalRemoteHostPlatform {
  if (platform === 'linux' || platform === 'darwin' || platform === 'win32') return platform
  throw new Error(`local remote host: unsupported host platform ${JSON.stringify(platform)}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse one strict remote-host identity response body. */
export function parseLocalRemoteHostIdentity(value: unknown): LocalRemoteHostIdentity {
  if (!isRecord(value)) throw new TypeError('local remote host: the reply must be an object')
  const actual = Object.keys(value).sort()
  const expected = [...REMOTE_HOST_KEYS].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError('local remote host: unexpected reply shape')
  }
  if (
    value.schema !== 1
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
    schema: 1,
    protocol: LOCAL_PROTOCOL,
    instanceId: value.instanceId,
    bundleVersion: value.bundleVersion,
    dshVersion: value.dshVersion,
    buildId: value.buildId,
    hostPlatform: value.hostPlatform,
    advertisedBaseUrl: value.advertisedBaseUrl,
  }
}

/** Build the route's exact Fetch handler for one frozen Host identity. */
export function createLocalRemoteHostHandler(
  identity: LocalRemoteHostIdentity,
): (request: Request) => Promise<Response> {
  return async () => Response.json(identity, {
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  })
}
