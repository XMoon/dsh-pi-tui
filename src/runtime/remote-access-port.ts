/**
 * The Client's narrow remote-access port: runtime network/reachability status
 * and the process-authenticated login/renewal URL provider.
 *
 * This is a semantic DTO independent of the private wire module (like
 * {@link WebAccessPort}): the public command-runner declaration never pulls the
 * Typert contract/protocol augmentation into the published root types.
 *
 * The login URL carries the Host's launch token. It is only ever requested by
 * an explicit user action (or the background renewal owner) and is never
 * stored in status state, diagnostics or the transcript.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote-access-port
 */

/** How this Host is reachable: loopback only, a LAN bind, or an advertised public base. */
export type RemoteAccessReachability = 'local-only' | 'lan-direct' | 'public-url'

/** The live runtime network/reachability status — no token, no URL query. */
export interface RemoteAccessStatus {
  readonly bindHost: string
  readonly port: number
  readonly listenOrigin: string
  readonly publicUrl: string
  readonly trustedHosts: readonly string[]
  readonly advertisedBaseUrl: string
  readonly reachability: RemoteAccessReachability
  readonly webserverOverridden: boolean
}

/** The official authenticated login/renewal URL. Secret-bearing: explicit action only. */
export interface RemoteAccessLoginUrl {
  readonly url: string
}

/** The optional request of {@link RemoteAccessPort.getLoginUrl}. */
export interface RemoteAccessLoginUrlRequest {
  readonly baseUrl?: string
}

/** The ONE Client-side remote-access surface over the Host's private service. */
export interface RemoteAccessPort {
  /** The Host's current runtime network status, read live on every call. */
  getStatus(): Promise<RemoteAccessStatus>
  /**
   * The official login/renewal URL. When `expectedGeneration` is supplied, the
   * URL is refused (thrown) BEFORE any dispatch if the live Connection
   * generation no longer matches it, so a link is never derived from a state
   * observed on another Host.
   */
  getLoginUrl(
    request?: RemoteAccessLoginUrlRequest,
    expectedGeneration?: unknown,
  ): Promise<RemoteAccessLoginUrl>
  /** The opaque identity of the CURRENT Connection generation (object identity). */
  currentGeneration(): unknown
  /** Observe Connection generation changes; returns an unsubscribe. */
  subscribeGeneration(listener: () => void): () => void
}
