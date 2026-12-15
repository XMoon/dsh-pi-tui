/**
 * The Direct CUA access adapter (PR-5 / MAC-09 v2).
 *
 * It resolves the official `cuaAccess` Host service from the running Host
 * Context on EVERY call: the Computer Use provider can be enabled or disabled
 * after the TUI started, so capturing the service once would pin a stale
 * generation (or a false unavailable). An absent service is a definite
 * {@link CuaAccessUnavailableError}, never a fake macOS denial.
 *
 * This adapter adds no native code, no TCC access and no second provider: it
 * forwards the official methods and returns their real results.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/direct/cua-access-direct
 */

import { symbols } from '@deepseek-ai/cordis'
import {
  CuaAccessUnavailableError,
  type CuaAccessObservation,
  type CuaAccessPort,
  type CuaApplicationId,
  type CuaApplicationState,
  type CuaPermission,
  type CuaPtcConfiguration,
  type CuaSystemStatus,
} from '../cua-access-port.ts'

/** The minimal Host Context the adapter reads (the runner's real Context). */
export interface DirectCuaAccessContextLike {
  get(name: string): unknown
}

/** The official Host `cuaAccess` service face this adapter forwards. */
interface CuaAccessServiceLike {
  systemStatus(): Promise<CuaSystemStatus>
  applications(): Promise<CuaApplicationState>
  applicationIcons(): Promise<Record<string, string>>
  ptcConfiguration(): CuaPtcConfiguration
  requestPermission(permission: CuaPermission, locale: string): Promise<CuaSystemStatus>
  openSettings(permission: CuaPermission, locale: string): Promise<void>
  enablePersistentPtc(): Promise<void>
  revoke(id: CuaApplicationId): Promise<void>
  retryApproval(id: CuaApplicationId): Promise<void>
}

/** The one statement of the Direct unavailability (presentation reads it). */
export const DIRECT_CUA_ACCESS_REASON = 'The official Computer Use provider is not loaded on this Host.'

/** Forward the official Host service; resolve it lazily per call. */
export class DirectCuaAccessPort implements CuaAccessPort {
  private readonly ctx: DirectCuaAccessContextLike

  readonly observation: CuaAccessObservation = {
    // The service VALUE itself is the Direct observation basis: a plugin reload
    // can replace the provider while it stays present, and a present/absent
    // boolean would let an old confirmation dispatch to the new service.
    //
    // Cordis resolves every `ctx.get(service)` through a fresh traceable proxy,
    // so the raw value changes on EVERY read and can never be an identity
    // basis. Unwrap to the underlying service object first (the same rule the
    // Direct Settings authority follows); a real provider replacement changes
    // that underlying object, while repeat reads of one generation stay
    // identical.
    readSnapshot: () => {
      const service = this.ctx.get('cuaAccess') as
        | (CuaAccessServiceLike & { readonly [symbols.original]?: CuaAccessServiceLike })
        | undefined
      return service === undefined ? undefined : service[symbols.original] ?? service
    },
    subscribe: () => () => {},
  }

  constructor(ctx: DirectCuaAccessContextLike) {
    this.ctx = ctx
  }

  async readSystemStatus(): Promise<CuaSystemStatus> {
    return await this.service().systemStatus()
  }

  async readApplications(): Promise<CuaApplicationState> {
    return await this.service().applications()
  }

  async readApplicationIcons(): Promise<Readonly<Record<string, string>>> {
    return await this.service().applicationIcons()
  }

  async readPtcConfiguration(): Promise<CuaPtcConfiguration> {
    return await this.service().ptcConfiguration()
  }

  async requestPermission(permission: CuaPermission, locale: string): Promise<CuaSystemStatus> {
    return await this.service().requestPermission(permission, locale)
  }

  async openSettings(permission: CuaPermission, locale: string): Promise<void> {
    await this.service().openSettings(permission, locale)
  }

  async enablePersistentPtc(): Promise<void> {
    await this.service().enablePersistentPtc()
  }

  async revoke(id: CuaApplicationId): Promise<void> {
    await this.service().revoke(id)
  }

  async retryApproval(id: CuaApplicationId): Promise<void> {
    await this.service().retryApproval(id)
  }

  private service(): CuaAccessServiceLike {
    const service = this.ctx.get('cuaAccess')
    if (service === undefined || service === null) throw new CuaAccessUnavailableError(DIRECT_CUA_ACCESS_REASON)
    return service as CuaAccessServiceLike
  }
}
