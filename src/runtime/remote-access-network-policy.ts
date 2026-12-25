/**
 * The Client-facing semantic facade of the Host network policy.
 *
 * `scripts/application-architecture-gate.mjs` forbids `src/tui/**` from
 * importing the private experimental `runtime/remote/**` composition. The
 * pure validation/normalization helpers stay owned by
 * `runtime/remote/network-policy.ts`; this non-private semantic path simply
 * re-exports them, exactly like `runtime/remote-access-port.ts` does for the
 * remote-access DTOs. There is no second validation authority.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote-access-network-policy
 */

export {
  assertConcreteBindHost,
  assertTrustedAuthority,
  isLoopbackHostname,
  lanAutoPortAdvisory,
  parsePublicUrl,
  publicUrlTrustWarning,
} from './remote/network-policy.ts'
export type { PublicUrlTrustWarningInput, RemoteReachability } from './remote/network-policy.ts'
