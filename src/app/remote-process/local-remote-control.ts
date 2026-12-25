/**
 * The headless remote CLI runner: `remote status` and `remote link` (PR-3B).
 *
 * One short-lived management process reads the installed Profile through the
 * existing read-only scope inspection, authenticates the ONE live Host with the
 * official `/connect` Cookie + identity + fresh kernel check, performs exactly
 * ONE POST against the Owner-only `/api/pi-tui.remote-control` adapter, and
 * maps the reply to the fixed stdout/stderr/exit contract. It never starts a
 * Host, never opens a TUI/Client, never creates a Session/Agent/Writer and never
 * caches network state.
 *
 * ```text
 * runLocalRemoteControl -> inspectInstalledProfileScope -> authenticateLocalHost
 *   -> ONE POST /api/pi-tui.remote-control -> typed result
 * ```
 *
 * `remote link` is the ONE explicit action allowed to receive the official
 * login URL and passes it unchanged to stdout. `remote status` never carries a
 * token or a URL query.
 *
 * @module app/remote-process/local-remote-control
 */

import type { RemoteControlIntent } from '../../startup.ts'
import type { DaemonControlProfile, DaemonControlResult } from './local-daemon-control.ts'
import {
  assertClientHostCompatible,
  assertRecordedHostKernelIdentityCurrent,
  authenticateLocalHost,
  inspectHostProcess,
  readLocalRecord,
  sameLocalInstanceRecord,
  type LocalInstanceRecord,
  type VerifiedLocalHost,
} from './local-discovery.ts'
import { inspectInstalledProfileScope, type LocalScopeIdentity } from './local-scope.ts'
import {
  LOCAL_REMOTE_CONTROL_MAX_RESPONSE_BYTES,
  LOCAL_REMOTE_CONTROL_ROUTE,
  LOCAL_REMOTE_CONTROL_TIMEOUT_MS,
  parseLocalRemoteControlReply,
  type LocalRemoteControlReply,
} from './local-remote-control-route.ts'
import {
  isLoopbackHostname,
  lanAutoPortAdvisory,
  publicUrlTrustWarning,
} from '../../runtime/remote/network-policy.ts'
import type { PiTuiRemoteAccessStatus } from '../../runtime/remote/pi-tui-remote-access-contract.ts'

/** The fixed failure vocabulary of the headless remote CLI. */
export type RemoteControlErrorCode =
  | 'UNSUPPORTED_PLATFORM'
  | 'HOST_NOT_RUNNING'
  | 'HOST_IDENTITY_REFUSED'
  | 'HOST_AUTH_FAILED'
  | 'REMOTE_CLI_UNAVAILABLE'

const EXIT_CODE: Readonly<Record<RemoteControlErrorCode, number>> = {
  UNSUPPORTED_PLATFORM: 3,
  HOST_NOT_RUNNING: 3,
  HOST_IDENTITY_REFUSED: 3,
  HOST_AUTH_FAILED: 3,
  REMOTE_CLI_UNAVAILABLE: 4,
}

/** The one plaintext non-loopback warning text (non-color-only). */
const PLAINTEXT_HTTP_WARNING = 'Plain HTTP on a non-loopback address: sign-in links and cookies travel unencrypted. Use HTTPS through a reverse proxy, Tailscale Serve or a tunnel.'

/** One stable failure with its fixed exit class and a local-only reason. */
class RemoteControlError extends Error {
  readonly code: RemoteControlErrorCode
  readonly exitCode: number
  readonly reason: string
  constructor(code: RemoteControlErrorCode, reason: string, cause?: unknown) {
    super(reason, cause === undefined ? undefined : { cause })
    this.name = 'RemoteControlError'
    this.code = code
    this.exitCode = EXIT_CODE[code]
    this.reason = reason
  }
}

/** Injectable OS/discovery seams; production omits every one of them. */
export interface LocalRemoteControlDeps {
  readonly platform?: NodeJS.Platform
  readonly readRecord?: (scope: LocalScopeIdentity) => LocalInstanceRecord | undefined
  readonly inspectProcess?: (record: LocalInstanceRecord) => 'alive' | 'dead'
  readonly authenticate?: (record: LocalInstanceRecord, scope: LocalScopeIdentity, signal?: AbortSignal) => Promise<VerifiedLocalHost>
  /** Fresh kernel-identity recheck seam; production reads the platform kernel. */
  readonly assertKernelIdentity?: (record: LocalInstanceRecord) => void
  readonly fetch?: typeof fetch
  readonly signal?: AbortSignal
}

/** One bounded HTTP observation result; `status: 0` means no response. */
interface RemoteControlHttpResult {
  readonly status: number
  readonly reply?: LocalRemoteControlReply
}

/** POSIX-safe single-argument quoting for the restart reminder. */
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)) return value
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

/** Strip control characters from one displayed value so it stays one line. */
function singleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, '')
}

/** Replace private paths/URLs and control characters in a human reason. */
function sanitizeReason(text: string): string {
  const line = text.split(/\r?\n/u).map(part => part.trim()).find(part => part !== '') ?? ''
  return line
    .replace(/\/[^\s"']+/gu, '<path>')
    .replace(/https?:\/\/[^\s"']+/giu, '<url>')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .slice(0, 200)
}

function formatRemoteControlError(error: RemoteControlError): string {
  return `dsh-pi-tui remote: ${error.code}: ${sanitizeReason(error.reason)}\n`
}

/**
 * Classify a read request that produced no response. A live authenticated Host
 * can be slow or briefly unreachable, so a missing response is never proof that
 * it stopped: only a fresh same-scope record plus a dead process (or a removed
 * record) may claim HOST_NOT_RUNNING. A replaced instance is an identity
 * refusal; every unprovable case stays REMOTE_CLI_UNAVAILABLE.
 */
function readRequestFailure(verified: VerifiedLocalHost, scope: LocalScopeIdentity, deps: LocalRemoteControlDeps): RemoteControlError {
  try {
    const readRecord = deps.readRecord ?? readLocalRecord
    const inspect = deps.inspectProcess ?? inspectHostProcess
    const current = readRecord(scope)
    if (current === undefined) {
      return new RemoteControlError('HOST_NOT_RUNNING', 'the Host for this Profile is no longer running')
    }
    if (!sameLocalInstanceRecord(current, verified.record)) {
      return new RemoteControlError('HOST_IDENTITY_REFUSED', 'the Host identity changed while the request was in flight')
    }
    if (inspect(verified.record) === 'dead') {
      return new RemoteControlError('HOST_NOT_RUNNING', 'the Host for this Profile is no longer running')
    }
  } catch {
    // An unprovable death is not proof of death.
  }
  return new RemoteControlError('REMOTE_CLI_UNAVAILABLE', 'the authenticated Host did not answer the remote CLI request')
}

function platformOf(deps: LocalRemoteControlDeps): NodeJS.Platform {
  return deps.platform ?? process.platform
}

function notRunningReason(profile: DaemonControlProfile): string {
  return `the Host for this Profile is not running; start it with: dsh --profile ${shellQuote(profile.name)} daemon start`
}

/** Map a lower-level failure to the fixed remote CLI taxonomy. */
function toRemoteControlError(error: unknown): RemoteControlError {
  if (error instanceof RemoteControlError) return error
  const code = (error as { readonly code?: unknown } | undefined)?.code
  switch (code) {
    case 'B1_PLATFORM_UNSUPPORTED':
      return new RemoteControlError('UNSUPPORTED_PLATFORM', 'the remote CLI is only supported on Linux, macOS and Windows')
    case 'SCOPE_DIRECTORY_UNSAFE':
    case 'LOCAL_FILE_UNSAFE':
    case 'HOST_PROTOCOL_INCOMPATIBLE':
    case 'HOST_BUILD_INCOMPATIBLE':
    case 'HOST_IDENTITY_MISMATCH':
    case 'PROCESS_STARTTIME_UNAVAILABLE':
      return new RemoteControlError('HOST_IDENTITY_REFUSED', 'the local Host identity could not be verified for this Profile', error)
    case 'HOST_HANDOFF_UNAVAILABLE':
      return new RemoteControlError('HOST_NOT_RUNNING', 'the Host for this Profile is not running', error)
    case 'HOST_AUTH_FAILED':
    case 'HOST_UNRESPONSIVE':
      return new RemoteControlError('HOST_AUTH_FAILED', 'the local Host did not accept the authenticated handshake', error)
    default:
      return new RemoteControlError('REMOTE_CLI_UNAVAILABLE', 'an unexpected local remote CLI failure occurred', error)
  }
}

/** Read at most `maxBytes` of a response body; an oversize/unreadable body is `undefined`. */
async function readBoundedResponse(response: Response, maxBytes: number): Promise<string | undefined> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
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

/** Node's `RequestInit` omits the cache mode; the authenticated request is no-store. */
type LocalRequestInit = RequestInit & { readonly cache?: 'no-store' }

/** One bounded POST against the ONE Owner-only route. */
async function callRemoteControl(
  verified: VerifiedLocalHost,
  op: 'status' | 'link',
  deps: LocalRemoteControlDeps,
): Promise<RemoteControlHttpResult> {
  const signal = deps.signal === undefined
    ? AbortSignal.timeout(LOCAL_REMOTE_CONTROL_TIMEOUT_MS)
    : AbortSignal.any([deps.signal, AbortSignal.timeout(LOCAL_REMOTE_CONTROL_TIMEOUT_MS)])
  const init: LocalRequestInit = {
    method: 'POST',
    headers: { cookie: verified.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ schema: 1, instanceId: verified.identity.instanceId, op }),
    redirect: 'manual',
    cache: 'no-store',
    signal,
  }
  const fetchImpl = deps.fetch ?? fetch
  let response: Response
  try {
    response = await fetchImpl(`${verified.record.origin}${LOCAL_REMOTE_CONTROL_ROUTE}`, init)
  } catch {
    return { status: 0 }
  }
  let text: string | undefined
  try {
    text = await readBoundedResponse(response, LOCAL_REMOTE_CONTROL_MAX_RESPONSE_BYTES)
  } catch {
    text = undefined
  }
  const contentType = response.headers.get('content-type') ?? ''
  const cacheControl = response.headers.get('cache-control') ?? ''
  if (text === undefined || !/^application\/json\b/iu.test(contentType) || !/\bno-store\b/iu.test(cacheControl)) {
    return { status: response.status }
  }
  try {
    return { status: response.status, reply: parseLocalRemoteControlReply(text) }
  } catch {
    return { status: response.status }
  }
}

/**
 * Prove the reply still belongs to the authenticated Host: the reply must echo
 * THIS instance, the same-scope registry must still name the SAME instance and
 * the fresh kernel identity must still be that process. A host replaced during
 * the request cannot lend its answer to this CLI.
 */
function assertReplyBelongsToAuthenticatedHost(
  verified: VerifiedLocalHost,
  reply: { readonly instanceId: string },
  scope: LocalScopeIdentity,
  deps: LocalRemoteControlDeps,
): void {
  if (reply.instanceId !== verified.identity.instanceId) {
    throw new RemoteControlError('HOST_IDENTITY_REFUSED', 'the Host reply names a different instance')
  }
  assertAuthenticatedHostCurrent(verified, scope, deps)
}

/** Re-prove the same-scope registry record and fresh kernel identity. */
function assertAuthenticatedHostCurrent(
  verified: VerifiedLocalHost,
  scope: LocalScopeIdentity,
  deps: LocalRemoteControlDeps,
): void {
  const readRecord = deps.readRecord ?? readLocalRecord
  const current = readRecord(scope)
  if (current === undefined || !sameLocalInstanceRecord(current, verified.record)) {
    throw new RemoteControlError('HOST_IDENTITY_REFUSED', 'the Host identity changed while the request was in flight')
  }
  const assertKernel = deps.assertKernelIdentity ?? assertRecordedHostKernelIdentityCurrent
  assertKernel(verified.record)
}

/**
 * Validate the official authenticated login URL before printing it: it must
 * match the Host's advertised base origin AND its full entry pathname, with
 * exactly one non-empty `token` parameter.
 */
function assertAuthenticatedRemoteLinkUrl(raw: string, advertisedBaseUrl: string): string {
  let url: URL
  let base: URL
  try {
    url = new URL(raw)
    base = new URL(advertisedBaseUrl)
  } catch {
    throw new RemoteControlError('REMOTE_CLI_UNAVAILABLE', 'the Host returned an unparsable remote login URL')
  }
  const tokens = url.searchParams.getAll('token')
  const keys = [...url.searchParams.keys()]
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.origin !== base.origin
    || url.pathname !== base.pathname
    || !base.pathname.endsWith('/')
    || url.username !== ''
    || url.password !== ''
    || url.hash !== ''
    || tokens.length !== 1
    || tokens[0] === ''
    || keys.length !== 1
  ) {
    throw new RemoteControlError('REMOTE_CLI_UNAVAILABLE', 'the Host returned an unexpected remote login URL')
  }
  return raw
}

/** The listener protocol the official Host/Origin trust fence also sees. */
function listenerProtocol(listenOrigin: string): 'http:' | 'https:' {
  try {
    return new URL(listenOrigin).protocol === 'https:' ? 'https:' : 'http:'
  } catch {
    return 'http:'
  }
}

/** Whether the advertised base is plaintext HTTP to a non-loopback host. */
function plaintextHttpRisk(advertisedBaseUrl: string): boolean {
  let url: URL
  try {
    url = new URL(advertisedBaseUrl)
  } catch {
    return false
  }
  return url.protocol === 'http:' && !isLoopbackHostname(url.hostname)
}

/** Format the live remote-access diagnostics; never a token or URL query. */
function formatRemoteStatus(status: PiTuiRemoteAccessStatus, profile: DaemonControlProfile): string {
  const lines = [
    `reachability=${status.reachability}`,
    `bind-host=${singleLine(status.bindHost)}`,
    `port=${String(status.port)}`,
    `listen-origin=${singleLine(status.listenOrigin)}`,
    `public-url=${status.publicUrl === '' ? '(none)' : singleLine(status.publicUrl)}`,
    `trusted-hosts=${status.trustedHosts.length === 0 ? '(none)' : status.trustedHosts.map(singleLine).join(', ')}`,
    `advertised-base-url=${singleLine(status.advertisedBaseUrl)}`,
    `webserver-overridden=${status.webserverOverridden ? 'true' : 'false'}`,
  ]
  if (plaintextHttpRisk(status.advertisedBaseUrl)) lines.push(`warning=${PLAINTEXT_HTTP_WARNING}`)
  const trustWarning = publicUrlTrustWarning({
    bindHost: status.bindHost,
    publicUrl: status.publicUrl,
    trustedHosts: status.trustedHosts,
    protocol: listenerProtocol(status.listenOrigin),
  })
  if (trustWarning !== undefined) lines.push(`warning=${trustWarning}`)
  // The live status DTO carries the bound port, not the next-cold-start port
  // policy (a fixed port and "auto" can bind the same number). The Q2 guidance
  // is therefore phrased conditionally for a LAN direct listener without an
  // advanced webserver override (which owns the port axis itself).
  const advisory = status.reachability === 'lan-direct' && !status.webserverOverridden
    ? lanAutoPortAdvisory({ bindHost: status.bindHost, port: 'auto' })
    : undefined
  if (advisory !== undefined) {
    lines.push(`advisory=If the next Host start uses port "auto": ${advisory}. Check the policy with: dsh --profile ${shellQuote(profile.name)} daemon port`)
  }
  lines.push(`note=Network preference changes apply on the next Host start only; run "dsh --profile ${shellQuote(profile.name)} daemon restart" when the Host is idle.`)
  return `${lines.join('\n')}\n`
}

/** Map one status/link reply failure to its fixed remote CLI error. */
function replyFailure(status: number, reply: LocalRemoteControlReply | undefined): RemoteControlError | undefined {
  if (status === 0) return undefined
  if (status === 401 || status === 403) {
    return new RemoteControlError('HOST_AUTH_FAILED', 'the Host rejected the authenticated remote CLI request')
  }
  if (status === 404) {
    return new RemoteControlError('REMOTE_CLI_UNAVAILABLE', 'this Host build does not support the remote CLI; restart the Host from the current install')
  }
  if (status === 409) {
    return new RemoteControlError('HOST_IDENTITY_REFUSED', 'the Host reply names a different instance')
  }
  if (reply?.kind === 'error') {
    if (reply.error === 'REMOTE_INSTANCE_MISMATCH') {
      return new RemoteControlError('HOST_IDENTITY_REFUSED', 'the Host instance changed before the remote CLI request was answered')
    }
    return new RemoteControlError('REMOTE_CLI_UNAVAILABLE', 'the Host could not answer the remote CLI request')
  }
  return undefined
}

/**
 * Run ONE headless remote command for ONE official Profile. Every failure is
 * mapped to a fixed code/exit; no raw Error message, Host response body,
 * Cookie, authenticated URL or private path reaches stdout/stderr.
 */
export async function runLocalRemoteControl(
  intent: RemoteControlIntent,
  profile: DaemonControlProfile,
  deps: LocalRemoteControlDeps = {},
): Promise<DaemonControlResult> {
  try {
    const platform = platformOf(deps)
    if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
      throw new RemoteControlError('UNSUPPORTED_PLATFORM', 'the remote CLI is only supported on Linux, macOS and Windows')
    }
    const scope = inspectInstalledProfileScope({
      dshHome: profile.home,
      profileDir: profile.dir,
      packageRoot: profile.packageRoot,
      dshVersion: profile.dshVersion,
    })
    const readRecord = deps.readRecord ?? readLocalRecord
    const record = readRecord(scope)
    if (record === undefined) throw new RemoteControlError('HOST_NOT_RUNNING', notRunningReason(profile))
    const inspect = deps.inspectProcess ?? inspectHostProcess
    if (inspect(record) === 'dead') throw new RemoteControlError('HOST_NOT_RUNNING', notRunningReason(profile))
    assertClientHostCompatible(record, scope)
    const authenticate = deps.authenticate ?? authenticateLocalHost
    const verified = await authenticate(record, scope, deps.signal)
    deps.signal?.throwIfAborted()

    const result = await callRemoteControl(verified, intent.verb, deps)
    if (result.status === 0) throw readRequestFailure(verified, scope, deps)
    const failure = replyFailure(result.status, result.reply)
    if (failure !== undefined) throw failure

    if (intent.verb === 'status') {
      if (result.status !== 200 || result.reply?.kind !== 'status') {
        throw new RemoteControlError('REMOTE_CLI_UNAVAILABLE', 'the Host returned no readable remote status')
      }
      assertReplyBelongsToAuthenticatedHost(verified, result.reply, scope, deps)
      return { code: 0, stdout: formatRemoteStatus(result.reply.status, profile), stderr: '' }
    }
    if (result.status !== 200 || result.reply?.kind !== 'link') {
      throw new RemoteControlError('REMOTE_CLI_UNAVAILABLE', 'the Host returned no readable remote login URL')
    }
    assertReplyBelongsToAuthenticatedHost(verified, result.reply, scope, deps)
    const url = assertAuthenticatedRemoteLinkUrl(result.reply.url, result.reply.advertisedBaseUrl)
    return { code: 0, stdout: `${url}\n`, stderr: '' }
  } catch (error) {
    const failure = toRemoteControlError(error)
    return { code: failure.exitCode, stdout: '', stderr: formatRemoteControlError(failure) }
  }
}
