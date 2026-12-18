/**
 * Transport-neutral semantic port for the official Host terminal controller.
 *
 * The Host `terminalController` is the sole authority for Session-owned
 * terminals, process lifetime and input ownership. This port reuses the
 * official generated `/types` wire shapes directly — no mirrored terminal
 * types and no local terminal state machine.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/terminal-port
 */

import type { RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import type {
  TerminalCreateRequest,
  TerminalEnvironment,
  TerminalFrame,
  TerminalHandBackOutcome,
  TerminalInput,
  TerminalShell,
  WebTerminalId,
  WebTerminalInfo,
} from '@deepseek-ai/dsh-api-terminal-controller/types'

export interface TerminalPort {
  environment(sessionId: string, signal?: AbortSignal): Promise<TerminalEnvironment>
  shells(sessionId: string, signal?: AbortSignal): Promise<readonly TerminalShell[]>
  list(sessionId: string, signal?: AbortSignal): Promise<readonly WebTerminalInfo[]>
  create(sessionId: string, request: TerminalCreateRequest, signal?: AbortSignal): Promise<WebTerminalInfo>
  watch(sessionId: string, signal: AbortSignal): AsyncIterable<readonly WebTerminalInfo[]>
  attach(sessionId: string, id: WebTerminalId, signal: AbortSignal): RemoteStreamHandle<TerminalFrame, TerminalInput>
  handBack(sessionId: string, id: WebTerminalId, confirmed: boolean, signal?: AbortSignal): Promise<TerminalHandBackOutcome>
  close(sessionId: string, id: WebTerminalId, signal?: AbortSignal): Promise<void>
  dispose(): void
}

function fail(operation: string): never {
  throw new Error(`terminal: the official terminal Remote namespace is not available (${operation})`)
}

/**
 * Truthful-unavailable port for compositions without a terminal Remote
 * namespace. Every operation fails closed; there is no local fallback.
 */
export function unavailableTerminalPort(): TerminalPort {
  return {
    environment: async () => fail('environment'),
    shells: async () => fail('shells'),
    list: async () => fail('list'),
    create: async () => fail('create'),
    watch: () => fail('watch'),
    attach: () => fail('attach'),
    handBack: async () => fail('handBack'),
    close: async () => fail('close'),
    dispose: () => {},
  }
}
