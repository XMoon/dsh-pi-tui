/**
 * The private `piTuiRemoteAccess` Host service: live network status and the
 * process-authenticated login/renewal URL provider.
 *
 * It is independent of the official Web frontend: `/web` may be OFF (zero Web
 * SPA/UI rows mounted) and this service still answers. `getStatus()` never
 * carries a token; `getLoginUrl()` is the ONE explicit-action provider that
 * collects the official `webserver/entry-url` for the frozen advertised base,
 * or for a caller-supplied base only after the official trust policy passes.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/remote-access
 */

import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import {
  PI_TUI_HOST_NETWORK_FACTS,
  PI_TUI_REMOTE_ACCESS_NAMESPACE,
  parsePiTuiRemoteAccessLoginUrlRequest,
  type PiTuiHostNetworkFacts,
  type PiTuiRemoteAccessLoginUrl,
  type PiTuiRemoteAccessLoginUrlRequest,
  type PiTuiRemoteAccessStatus,
} from '../../../runtime/remote/pi-tui-remote-access-contract.ts'
import {
  isTrustedBaseUrl,
  parsePublicUrl,
  resolveReachability,
} from '../../../runtime/remote/network-policy.ts'
import {
  resolveOfficialAuthenticatedUrl,
  type PiTuiEntryUrlEmitter,
} from '../../../runtime/remote/pi-tui-web-access-contract.ts'

/** The narrow official webserver face this service reads per call. */
interface HostWebServerLike {
  readonly host: string
  readonly port: number
  readonly protocol?: string
  getOrigin(): string
}

/**
 * The private remote-access Host service. One instance per built-in Host
 * Runtime; the service leaves with the owning fiber.
 */
export class PiTuiRemoteAccessHostService extends TypertRemoteService {
  static readonly inject = ['typert']

  constructor(ctx: Context) {
    super(ctx, PI_TUI_REMOTE_ACCESS_NAMESPACE)
  }

  /** The live runtime network/reachability status (no token, no URL query). */
  async getStatus(): Promise<PiTuiRemoteAccessStatus> {
    this.assertOwner()
    return this.readStatus()
  }

  /**
   * The owner-only exact Fetch route's view of the live status. The official
   * Connection route admission already restricted the route to an Owner peer,
   * and exact Fetch handlers have no Typert Remote invocation on this Context;
   * this entry point is not a registered Remote endpoint.
   */
  async getStatusForOwnerRoute(): Promise<PiTuiRemoteAccessStatus> {
    return this.readStatus()
  }

  private readStatus(): PiTuiRemoteAccessStatus {
    const webServer = this.webServer()
    const facts = this.networkFacts()
    const bindHost = webServer.host
    const publicUrl = facts.publicUrl
    return {
      bindHost,
      port: webServer.port,
      listenOrigin: webServer.getOrigin(),
      publicUrl,
      trustedHosts: [...facts.trustedHosts],
      advertisedBaseUrl: facts.advertisedBaseUrl,
      reachability: resolveReachability(bindHost, publicUrl),
      webserverOverridden: facts.webserverOverridden,
    }
  }

  /**
   * The official process login URL for the frozen advertised base by default.
   * A caller-supplied `baseUrl` must first be a canonical public URL AND pass
   * the official trust policy (loopback / bindHost / trustedHosts); `publicUrl`
   * is never implicitly added to `trustedHosts`.
   */
  async getLoginUrl(request: PiTuiRemoteAccessLoginUrlRequest | undefined): Promise<PiTuiRemoteAccessLoginUrl> {
    this.assertOwner()
    return this.readLoginUrl(request)
  }

  /** The owner-only exact Fetch route's login link for the frozen advertised base. */
  async getLoginUrlForOwnerRoute(): Promise<PiTuiRemoteAccessLoginUrl> {
    return this.readLoginUrl(undefined)
  }

  private readLoginUrl(request: PiTuiRemoteAccessLoginUrlRequest | undefined): PiTuiRemoteAccessLoginUrl {
    const parsed = parsePiTuiRemoteAccessLoginUrlRequest(request)
    const webServer = this.webServer()
    const facts = this.networkFacts()
    let baseUrl: string
    if (parsed.baseUrl === undefined) {
      baseUrl = facts.advertisedBaseUrl
    } else {
      const url = parsePublicUrl(parsed.baseUrl)
      const protocol = webServer.protocol === 'https:' ? 'https:' : 'http:'
      if (!isTrustedBaseUrl(url, { bindHost: webServer.host, trustedHosts: facts.trustedHosts }, protocol)) {
        throw new Error('piTuiRemoteAccess: the requested login URL base is not trusted by loopback, bindHost or trustedHosts')
      }
      baseUrl = url.href
    }
    const url = resolveOfficialAuthenticatedUrl(
      this.ctx as unknown as PiTuiEntryUrlEmitter,
      webServer,
      baseUrl,
    )
    if (url === undefined) {
      throw new Error('piTuiRemoteAccess: the Host has no official authenticated entry URL provider for the requested base')
    }
    return { url }
  }

  private webServer(): HostWebServerLike {
    const webServer = this.ctx.reflect.get('webServer') as HostWebServerLike | undefined
    if (webServer === undefined || typeof webServer.getOrigin !== 'function') {
      throw new Error('piTuiRemoteAccess: the Host has no official WebServer service')
    }
    return webServer
  }

  private networkFacts(): PiTuiHostNetworkFacts {
    const facts = this.ctx.reflect.get(PI_TUI_HOST_NETWORK_FACTS) as PiTuiHostNetworkFacts | undefined
    if (facts === undefined) {
      throw new Error('piTuiRemoteAccess: the Host network facts are not attached')
    }
    return facts
  }

  /** The exact authenticated-Owner gate, run before any network read. */
  private assertOwner(): void {
    if (!this.isOwnerInvocation(this.ctx.invocation)) {
      throw new Error('piTuiRemoteAccess: network access details are restricted to the authenticated Owner peer')
    }
  }

  private isOwnerInvocation(invocation: RemoteInvocation | undefined): invocation is RemoteInvocation {
    return invocation !== undefined
      && invocation.peer.principal.kind === 'owner'
      && !invocation.signal.aborted
      && !invocation.peer.signal.aborted
  }
}
