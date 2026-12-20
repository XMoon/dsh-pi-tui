/**
 * Transport-neutral semantic port for the optional Host side-conversation
 * capability.
 *
 * The Host `sidechat` Remote namespace, the parent Session's
 * `sideConversations` projection and the official Session list are the sole
 * authorities. Missing plugin mounting is an explicit `unavailable` state,
 * never a fabricated empty list.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/sidechat-port
 */

import type { SelectedSessionTitleFormat } from './selected-session-title-port.ts'

export type SideConversationStatus = 'attention' | 'running' | 'idle'
export type SideConversationAttentionKind = 'approval' | 'question' | 'plan-review'

export interface SideConversationSummary {
  readonly sessionId: string
  readonly parentSessionId: string
  /** Durable Host title when present (used to seed rename input); undefined when unnamed. */
  readonly title?: string
  /** Human-facing display label (`displayTitle ?? title ?? sessionId`). */
  readonly displayTitle: string
  readonly updatedAt: number
  readonly running: boolean
  readonly status: SideConversationStatus
  readonly attentionKind?: SideConversationAttentionKind
  /** First-use index from Host `sideConversations` projection (deterministic tie-breaker). */
  readonly firstUseIndex: number
  /** Official on-disk title format fact carried by the accepted Session row. */
  readonly formatStatus?: SelectedSessionTitleFormat
}

export type SideConversationsAvailability =
  | 'unavailable'        // sidechat Remote namespace not mounted in this Profile
  | 'disconnected'       // Connection generation currently absent
  | 'loading'            // sessions.list phase !== 'ready'
  | 'projection-missing' // parent projection absent / loading / error / lacks `sideConversations` key
  | 'ready'              // authoritative Host `sideConversations` array read

export interface SideConversationsSnapshot {
  readonly availability: SideConversationsAvailability
  readonly items: readonly SideConversationSummary[]
}

export type SidechatForkOutcome =
  | { readonly kind: 'forked'; readonly sessionId: string }
  | { readonly kind: 'forked-workspace-attach-failed'; readonly sessionId: string; readonly message: string }
  | { readonly kind: 'no-started-turn'; readonly message: string }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'not-found'; readonly message: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'indeterminate'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string }

export type SidechatArchiveUnusedOutcome =
  | { readonly kind: 'archived' }
  | { readonly kind: 'kept' }
  | { readonly kind: 'not-found'; readonly message: string }
  | { readonly kind: 'refused'; readonly message: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'indeterminate'; readonly message: string }
  | { readonly kind: 'failed'; readonly message: string }

export type SidechatListedOutcome = 'listed' | 'cancelled' | 'disconnected'

export interface SidechatPort {
  /** True when the Profile mounted the `sidechat` Remote namespace. */
  available(): boolean
  fork(
    parentSessionId: string,
    options?: { readonly titlePrefix?: string; readonly signal?: AbortSignal },
  ): Promise<SidechatForkOutcome>
  /** Wait until `childSessionId` appears in `sessions.list.byId` (required before `retain()`). */
  waitUntilListed(childSessionId: string, signal?: AbortSignal): Promise<SidechatListedOutcome>
  archiveUnused(
    sideSessionId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SidechatArchiveUnusedOutcome>
  readSideConversations(parentSessionId: string): SideConversationsSnapshot
  subscribeSideConversations(parentSessionId: string, listener: () => void): () => void
  /** Request Host projection refresh for `parentSessionId` when `sideConversations` is missing. */
  refreshProjections(parentSessionId: string): Promise<void>
  dispose(): void
}

/**
 * Truthful-unavailable port for compositions without a sidechat Remote
 * namespace. Every operation reports unavailability; no local fallback exists.
 */
export function unavailableSidechatPort(): SidechatPort {
  return {
    available: () => false,
    fork: async () => ({ kind: 'unavailable' }),
    waitUntilListed: async () => 'disconnected',
    archiveUnused: async () => ({ kind: 'unavailable' }),
    readSideConversations: () => ({ availability: 'unavailable', items: [] }),
    subscribeSideConversations: () => () => {},
    refreshProjections: async () => {},
    dispose: () => {},
  }
}
