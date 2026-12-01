/**
 * The one official Session-create fact shared by the Native and ACP ingress
 * mappings: a `session/workspace-attach-failed` RemoteError carrying the actual
 * non-empty published Session id in its `details`.
 *
 * This decoder only recognizes the official error record. It has no Host
 * imports, state or fallback: a missing code, malformed details or empty id is
 * not a published Session.
 */
export function publishedSessionIdOfCreateError(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as { readonly code?: unknown; readonly details?: unknown }
  if (record.code !== 'session/workspace-attach-failed') return undefined
  if (typeof record.details !== 'object' || record.details === null) return undefined
  const sessionId = (record.details as { readonly sessionId?: unknown }).sessionId
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
}
