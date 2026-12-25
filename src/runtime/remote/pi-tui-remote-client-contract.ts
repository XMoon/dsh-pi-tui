/**
 * The private `piTuiRemoteClient` lifecycle contract: the ONE authenticated
 * lease admission stream a remote TUI Client root owns over the official mux.
 *
 * ```text
 * endpoint   @xmoon76/dsh-pi-tui#piTuiRemoteClient/open
 * service    piTuiRemoteClient   (Host Cordis service key)
 * namespace  piTuiRemoteClient   (wire namespace)
 * method     open(clientId, signal) -> leaseId (Host-generated random uuid)
 * mode       stream
 * ```
 *
 * The stream yields exactly ONE item: a Host-generated random `leaseId`. It
 * sends no heartbeat. Its lifetime is the exact `invocation.signal` of the
 * stream invocation; cancellation, socket loss, Peer disposal and Host scope
 * shutdown all invalidate the lease and run the Host cleanup exactly once.
 *
 * `clientId` is a process-stable random identifier used ONLY to replace a
 * prior lease within the SAME exact Peer scope; it is never a credential and
 * never accepted across a different Peer. The Host keys records by the exact
 * `PeerScope` object plus `clientId`, and a lease is only current for the
 * exact Peer object that opened it.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-remote-client-contract
 */

import type {
  InvocationDescriptor,
  RemoteStreamHandle,
  TypertCodec,
} from '@deepseek-ai/dsh-typert-protocol'

/** The npm package that owns the private Remote methods. */
export const PI_TUI_REMOTE_CLIENT_PACKAGE = '@xmoon76/dsh-pi-tui'

/** The wire namespace (and Host Cordis service key) of the private service. */
export const PI_TUI_REMOTE_CLIENT_NAMESPACE = 'piTuiRemoteClient'

/** The lifecycle stream's stable identity. */
export const PI_TUI_REMOTE_CLIENT_OPEN_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiRemoteClient/open'

/** One process-stable random client identifier: no whitespace or delimiters
 *  outside a small URL-safe alphabet; bounded to 128 characters. */
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u

/** A Host-generated lease identifier (lowercase RFC 4122 uuid form). */
const LEASE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** Strictly validate one `clientId` wire value. */
export function parsePiTuiRemoteClientId(value: unknown): string {
  if (typeof value !== 'string' || !CLIENT_ID_PATTERN.test(value)) {
    throw new TypeError(
      'piTuiRemoteClient/open: clientId must be 1-128 characters of [A-Za-z0-9._:-]',
    )
  }
  return value
}

/** Strictly validate one Host-generated lease identifier (downlink items are
 *  not codec-decoded by the Gateway, so the Client calls this explicitly). */
export function parsePiTuiRemoteLeaseId(value: unknown): string {
  if (typeof value !== 'string' || !LEASE_ID_PATTERN.test(value)) {
    throw new TypeError('piTuiRemoteClient/open: leaseId must be a lowercase RFC 4122 uuid')
  }
  return value
}

const CLIENT_ID_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: '@xmoon76/dsh-pi-tui#piTuiRemoteClient/open:clientId',
  create: () => ({ parse: parsePiTuiRemoteClientId }),
  decode: parsePiTuiRemoteClientId,
}

const LEASE_ID_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: '@xmoon76/dsh-pi-tui#piTuiRemoteClient/open:leaseId',
  create: () => ({ parse: parsePiTuiRemoteLeaseId }),
  decode: parsePiTuiRemoteLeaseId,
}

/** The ONE shared `open` descriptor both contributions derive from. */
export const PI_TUI_REMOTE_CLIENT_OPEN: InvocationDescriptor = {
  id: PI_TUI_REMOTE_CLIENT_OPEN_ENDPOINT,
  service: PI_TUI_REMOTE_CLIENT_NAMESPACE,
  namespace: PI_TUI_REMOTE_CLIENT_NAMESPACE,
  method: 'open',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'clientId', wire: 'clientId', source: 'json', codec: CLIENT_ID_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: LEASE_ID_CODEC,
}

/** The mounted Client namespace slice the lease owner consumes. */
export interface PiTuiRemoteClientNamespace {
  open(clientId: string, signal?: AbortSignal): RemoteStreamHandle<string, never>
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    'piTuiRemoteClient/open': (
      clientId: string,
      signal?: AbortSignal,
    ) => RemoteStreamHandle<string, never>
  }

  interface TypertRemoteNamespaceMap {
    'piTuiRemoteClient': {
      open(clientId: string, signal?: AbortSignal): RemoteStreamHandle<string, never>
    }
  }
}
