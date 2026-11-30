/**
 * The narrow Remote accepted-history read seam.
 *
 * It is the transport-neutral shape the application presentation bundle exposes
 * to the Client-local search owner: strict wire requests and the Host's own
 * typed answer unions. It names no Client object, no transport and no Host
 * service, so `app/**` can carry the capability without importing the Remote
 * implementation.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/history-search-read-port
 */

import type {
  HistoryBlankDirectoryRecallRequest,
  HistoryBlankDirectoryRecallResponse,
  HistoryReadTextRequest,
  HistoryReadTextResponse,
  HistorySearchRequest,
  HistorySearchResponse,
  HistorySessionRecallRequest,
  HistorySessionRecallResponse,
} from './history-search-dto.ts'

export interface HistorySearchReadPort {
  search(request: HistorySearchRequest, signal: AbortSignal): Promise<HistorySearchResponse>
  readText(request: HistoryReadTextRequest, signal: AbortSignal): Promise<HistoryReadTextResponse>
  /** ONE bounded session-scoped recall read; no query, cursor or caller limit. */
  readSessionRecall(
    request: HistorySessionRecallRequest,
    signal: AbortSignal,
  ): Promise<HistorySessionRecallResponse>
  /** Optional on older Hosts; absence is a truthful unavailable capability. */
  readBlankDirectoryRecall?(
    request: HistoryBlankDirectoryRecallRequest,
    signal: AbortSignal,
  ): Promise<HistoryBlankDirectoryRecallResponse>
}
