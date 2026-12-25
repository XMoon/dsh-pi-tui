/**
 * The ONE private Owner-only HTTP adapter for the headless remote CLI
 * (`remote status` / `remote link`).
 *
 * The Host already owns the ONE remote access authority: the live
 * `PiTuiRemoteAccessHostService` (`getStatus` / `getLoginUrl`). This route is a
 * short-lived transport entry registered through the official
 * `connection.fetch.register`; the official Connection owner admission runs
 * BEFORE this handler, and the adapter never keeps a cache, a token or a second
 * network state. It works with `/web` OFF.
 *
 * ```text
 * CLI: POST /api/pi-tui.remote-control -> PiTuiRemoteAccessHostService
 * ```
 *
 * The status operation never carries a token or a URL query. The link operation
 * is the ONE explicit action that returns the official authenticated login URL.
 *
 * @module app/remote-process/local-remote-control-route
 */

import type { PiTuiRemoteAccessStatus } from '../../runtime/remote/pi-tui-remote-access-contract.ts'
import { parsePiTuiRemoteAccessStatus } from '../../runtime/remote/pi-tui-remote-access-contract.ts'
import { parsePublicUrl } from '../../runtime/remote/network-policy.ts'

/** The one Owner-only authenticated route of the headless remote CLI. */
export const LOCAL_REMOTE_CONTROL_ROUTE = '/api/pi-tui.remote-control'

/** Hard request-body bound; the POST body is a few dozen bytes. */
export const LOCAL_REMOTE_CONTROL_MAX_REQUEST_BYTES = 512

/** Hard response-body bound the CLI accepts (the status DTO is below 1 KiB). */
export const LOCAL_REMOTE_CONTROL_MAX_RESPONSE_BYTES = 16 * 1024

/** Bound on one CLI request after authentication has completed. */
export const LOCAL_REMOTE_CONTROL_TIMEOUT_MS = 10_000

/** The two verbs the route answers. */
export type LocalRemoteControlOp = 'status' | 'link'

/** Stable application error codes the route returns; never a Host message. */
export type LocalRemoteControlErrorCode =
  | 'REMOTE_INVALID_REQUEST'
  | 'REMOTE_INSTANCE_MISMATCH'
  | 'REMOTE_CLI_UNAVAILABLE'

/**
 * The narrow remote-access service view this transport adapter borrows. Both
 * entries are the owner-route view of the ONE live `PiTuiRemoteAccessHostService`:
 * the official Connection route admission has already proved an Owner peer, so
 * these intentional route-facing entry points do not require a Typert Remote
 * invocation.
 */
export interface LocalRemoteControlService {
  getStatusForOwnerRoute(): Promise<PiTuiRemoteAccessStatus>
  getLoginUrlForOwnerRoute(): Promise<{ readonly url: string }>
}

/** One strictly parsed response body from the route. */
export type LocalRemoteControlReply =
  | { readonly kind: 'status'; readonly instanceId: string; readonly status: PiTuiRemoteAccessStatus }
  | {
      readonly kind: 'link'
      readonly instanceId: string
      readonly url: string
      readonly advertisedBaseUrl: string
    }
  | { readonly kind: 'error'; readonly error: LocalRemoteControlErrorCode }

/** The exact POST request body. */
interface LocalRemoteControlRequestBody {
  readonly schema: 1
  readonly instanceId: string
  readonly op: LocalRemoteControlOp
}

const ERROR_CODES: ReadonlySet<string> = new Set([
  'REMOTE_INVALID_REQUEST',
  'REMOTE_INSTANCE_MISMATCH',
  'REMOTE_CLI_UNAVAILABLE',
])
const OP_VALUES: ReadonlySet<string> = new Set(['status', 'link'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function isErrorCode(value: unknown): value is LocalRemoteControlErrorCode {
  return typeof value === 'string' && ERROR_CODES.has(value)
}

/** Read at most `maxBytes`; an oversize or unreadable body is `undefined`. */
async function readBoundedBody(request: Request, maxBytes: number): Promise<string | undefined> {
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > maxBytes) return undefined
  if (request.body === null) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return undefined
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')
}

/** The fixed response headers for every route reply, success or failure. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  })
}

function errorResponse(error: LocalRemoteControlErrorCode, status: number): Response {
  return jsonResponse({ schema: 1, error }, status)
}

/**
 * Parse one strict route response body. Both the route tests and the CLI use
 * this ONE validator, so the wire shape cannot drift into two implementations.
 * @param text - the raw UTF-8 response body.
 * @returns the discriminated reply.
 */
export function parseLocalRemoteControlReply(text: string): LocalRemoteControlReply {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    throw new TypeError('local remote control: the reply is not JSON')
  }
  if (!isRecord(value) || value.schema !== 1) {
    throw new TypeError('local remote control: the reply must be a schema-1 object')
  }
  if (hasExactKeys(value, ['schema', 'error'])) {
    if (!isErrorCode(value.error)) throw new TypeError('local remote control: unknown error code')
    return { kind: 'error', error: value.error }
  }
  if (hasExactKeys(value, ['schema', 'instanceId', 'status'])) {
    if (typeof value.instanceId !== 'string' || value.instanceId === '') {
      throw new TypeError('local remote control: the reply has no instance id')
    }
    return { kind: 'status', instanceId: value.instanceId, status: parsePiTuiRemoteAccessStatus(value.status) }
  }
  if (hasExactKeys(value, ['schema', 'instanceId', 'url', 'advertisedBaseUrl'])) {
    if (typeof value.instanceId !== 'string' || value.instanceId === '') {
      throw new TypeError('local remote control: the reply has no instance id')
    }
    if (typeof value.url !== 'string' || value.url === '') {
      throw new TypeError('local remote control: the reply has no URL')
    }
    if (typeof value.advertisedBaseUrl !== 'string' || value.advertisedBaseUrl === '') {
      throw new TypeError('local remote control: the reply has no advertised base URL')
    }
    let advertised: URL
    try {
      advertised = parsePublicUrl(value.advertisedBaseUrl)
    } catch {
      throw new TypeError('local remote control: the advertised base URL is not a canonical public URL')
    }
    if (advertised.href !== value.advertisedBaseUrl) {
      throw new TypeError('local remote control: the advertised base URL must be canonical')
    }
    return {
      kind: 'link',
      instanceId: value.instanceId,
      url: value.url,
      advertisedBaseUrl: value.advertisedBaseUrl,
    }
  }
  throw new TypeError('local remote control: unexpected reply shape')
}

/** Parse the exact POST body; `undefined` means invalid input. */
function parseRequestBody(text: string): LocalRemoteControlRequestBody | undefined {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    return undefined
  }
  if (!isRecord(value) || !hasExactKeys(value, ['schema', 'instanceId', 'op'])) return undefined
  if (value.schema !== 1 || typeof value.instanceId !== 'string' || value.instanceId === '') return undefined
  if (typeof value.op !== 'string' || !OP_VALUES.has(value.op)) return undefined
  return { schema: 1, instanceId: value.instanceId, op: value.op as LocalRemoteControlOp }
}

/**
 * Build the ONE Host route handler. It answers only for the CURRENT Host
 * instance and borrows the live remote-access authority once per request.
 * @param instanceId - this Host's published instance id.
 * @param remoteAccess - the Host-entry-owned remote access service.
 * @returns the registered route's `fetch` callback.
 */
export function createLocalRemoteControlHandler(
  instanceId: string,
  remoteAccess: LocalRemoteControlService,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') return errorResponse('REMOTE_INVALID_REQUEST', 405)
    const contentType = request.headers.get('content-type') ?? ''
    if (!/^application\/json\b/iu.test(contentType)) return errorResponse('REMOTE_INVALID_REQUEST', 415)
    const text = await readBoundedBody(request, LOCAL_REMOTE_CONTROL_MAX_REQUEST_BYTES)
    if (text === undefined) return errorResponse('REMOTE_INVALID_REQUEST', 400)
    const body = parseRequestBody(text)
    if (body === undefined) return errorResponse('REMOTE_INVALID_REQUEST', 400)
    // The instance check runs BEFORE any status or login-link read.
    if (body.instanceId !== instanceId) return errorResponse('REMOTE_INSTANCE_MISMATCH', 409)

    if (body.op === 'status') {
      let status: PiTuiRemoteAccessStatus
      try {
        status = await remoteAccess.getStatusForOwnerRoute()
      } catch {
        return errorResponse('REMOTE_CLI_UNAVAILABLE', 503)
      }
      return jsonResponse({ schema: 1, instanceId, status })
    }
    let status: PiTuiRemoteAccessStatus
    let login: { readonly url: string }
    try {
      status = await remoteAccess.getStatusForOwnerRoute()
      login = await remoteAccess.getLoginUrlForOwnerRoute()
    } catch {
      return errorResponse('REMOTE_CLI_UNAVAILABLE', 503)
    }
    return jsonResponse({
      schema: 1,
      instanceId,
      url: login.url,
      advertisedBaseUrl: status.advertisedBaseUrl,
    })
  }
}
