/**
 * The private `piTuiCompanionDraft` Remote contract: an Owner-only, bounded,
 * non-persistent relay from a companion Side Client to the main Client's
 * local Composer draft.
 *
 * ```text
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionDraft/watch
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionDraft/ack
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionDraft/insertQuote
 * service    piTuiCompanionDraft   (Host Cordis service key)
 * namespace  piTuiCompanionDraft   (wire namespace)
 * ```
 *
 * The Host never stores draft text: it only fans one insert delivery out to
 * live owner surface watchers and relays the main Client's explicit outcome.
 * Stream frames are validated explicitly by the Client because the Gateway's
 * `ClientStreamHandle.iterate()` yields downlink items without applying the
 * descriptor's `result` codec.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-companion-draft-contract
 */

import type {
  InvocationDescriptor,
  RemoteResult,
  RemoteStreamHandle,
  TypertCodec,
} from '@deepseek-ai/dsh-typert-protocol'
import { parsePiTuiRemoteLeaseId } from './pi-tui-remote-client-contract.ts'

/** The npm package that owns the private Remote methods. */
export const PI_TUI_COMPANION_DRAFT_PACKAGE = '@xmoon76/dsh-pi-tui'

/** The wire namespace (and Host Cordis service key) of the private service. */
export const PI_TUI_COMPANION_DRAFT_NAMESPACE = 'piTuiCompanionDraft'

/** Hard upper bound for one quote payload in UTF-8 bytes. */
export const PI_TUI_COMPANION_DRAFT_MAX_TEXT_BYTES = 64 * 1024

/** Shared total deadline for one `insertQuote` relay in milliseconds. */
export const PI_TUI_COMPANION_DRAFT_ACK_TIMEOUT_MS = 2_000

/** Hard upper bound for request and Session identifiers. */
export const PI_TUI_COMPANION_DRAFT_MAX_ID_LENGTH = 256

export const PI_TUI_COMPANION_DRAFT_WATCH_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionDraft/watch'
export const PI_TUI_COMPANION_DRAFT_ACK_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionDraft/ack'
export const PI_TUI_COMPANION_DRAFT_INSERT_QUOTE_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionDraft/insertQuote'
export const PI_TUI_COMPANION_DRAFT_WATCH_REMOTE_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionDraft/watchRemote'
export const PI_TUI_COMPANION_DRAFT_ACK_REMOTE_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionDraft/ackRemote'

/** One insertQuote request sent by a companion Side. */
export interface CompanionDraftInsertRequest {
  readonly requestId: string
  readonly targetSessionId: string
  readonly sourceSessionId: string
  readonly text: string
}

/** One delivery accepted by the main Client's live draft watcher. */
export interface CompanionDraftInsertDelivery extends CompanionDraftInsertRequest {
  /** Host epoch-ms expiry of the shared 2000ms relay deadline. */
  readonly expiresAt: number
}

/** The closed outcome vocabulary a main Client may acknowledge. */
export type CompanionDraftInsertAckOutcome =
  | 'inserted'
  | 'refused-not-viewing'
  | 'refused-busy'

/** The closed result vocabulary of one `insertQuote` request. */
export type CompanionDraftInsertOutcome =
  | CompanionDraftInsertAckOutcome
  | 'no-watcher'
  | 'timeout'
  | 'invalid'

/** The `insertQuote` result envelope. */
export interface CompanionDraftInsertResult {
  readonly outcome: CompanionDraftInsertOutcome
}

export type PiTuiCompanionDraftWatchCall =
  RemoteStreamHandle<CompanionDraftInsertDelivery, never>
export type PiTuiCompanionDraftInsertQuoteCall =
  RemoteResult<CompanionDraftInsertResult>
export type PiTuiCompanionDraftAckCall = RemoteResult<void>

/** The mounted Client namespace slice this package consumes. */
export interface PiTuiCompanionDraftNamespace {
  watch(signal?: AbortSignal): PiTuiCompanionDraftWatchCall
  ack(
    requestId: string,
    outcome: CompanionDraftInsertAckOutcome,
    signal?: AbortSignal,
  ): Promise<PiTuiCompanionDraftAckCall>
  insertQuote(
    request: CompanionDraftInsertRequest,
    signal?: AbortSignal,
  ): Promise<PiTuiCompanionDraftInsertQuoteCall>
  watchRemote(leaseId: string, signal?: AbortSignal): PiTuiCompanionDraftWatchCall
  ackRemote(
    leaseId: string,
    requestId: string,
    outcome: CompanionDraftInsertAckOutcome,
    signal?: AbortSignal,
  ): Promise<PiTuiCompanionDraftAckCall>
}

const ACK_OUTCOMES: readonly CompanionDraftInsertAckOutcome[] = [
  'inserted',
  'refused-not-viewing',
  'refused-busy',
]

const INSERT_OUTCOMES: readonly CompanionDraftInsertOutcome[] = [
  ...ACK_OUTCOMES,
  'no-watcher',
  'timeout',
  'invalid',
]

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label}: the value must be an object`)
  }
  return value as Record<string, unknown>
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new TypeError(`${label}: unexpected field ${JSON.stringify(key)}`)
  }
}

function parseIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '' || value.length > PI_TUI_COMPANION_DRAFT_MAX_ID_LENGTH) {
    throw new TypeError(
      `${label}: expected a non-empty string of at most ${PI_TUI_COMPANION_DRAFT_MAX_ID_LENGTH} characters`,
    )
  }
  return value
}

/** Validate one relay identifier. */
export function parsePiTuiCompanionDraftId(value: unknown, label = 'piTuiCompanionDraft id'): string {
  return parseIdentifier(value, label)
}

/** Validate one quote text payload against the hard UTF-8 byte bound. */
export function parsePiTuiCompanionDraftText(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError('piTuiCompanionDraft text: expected a string')
  }
  if (new TextEncoder().encode(value).byteLength > PI_TUI_COMPANION_DRAFT_MAX_TEXT_BYTES) {
    throw new TypeError(
      `piTuiCompanionDraft text: exceeds ${PI_TUI_COMPANION_DRAFT_MAX_TEXT_BYTES} UTF-8 bytes`,
    )
  }
  return value
}

/** Strictly validate and detach one insertQuote request. */
export function parsePiTuiCompanionDraftInsert(value: unknown): CompanionDraftInsertRequest {
  const label = 'piTuiCompanionDraft insert delivery'
  const record = recordOf(value, label)
  exactKeys(record, ['requestId', 'targetSessionId', 'sourceSessionId', 'text'], label)
  return {
    requestId: parseIdentifier(record.requestId, `${label}: requestId`),
    targetSessionId: parseIdentifier(record.targetSessionId, `${label}: targetSessionId`),
    sourceSessionId: parseIdentifier(record.sourceSessionId, `${label}: sourceSessionId`),
    text: parsePiTuiCompanionDraftText(record.text),
  }
}

/**
 * Explicit downlink frame validator for `watch`: an invalid frame is rejected
 * locally and never reaches the main Client draft authority.
 */
export function parsePiTuiCompanionDraftFrame(raw: unknown): CompanionDraftInsertDelivery | undefined {
  try {
    return parsePiTuiCompanionDraftFrameStrict(raw)
  } catch {
    return undefined
  }
}

function parsePiTuiCompanionDraftFrameStrict(raw: unknown): CompanionDraftInsertDelivery {
  const label = 'piTuiCompanionDraft watch frame'
  const record = recordOf(raw, label)
  exactKeys(record, ['requestId', 'targetSessionId', 'sourceSessionId', 'text', 'expiresAt'], label)
  const request = parsePiTuiCompanionDraftInsert({
    requestId: record.requestId,
    targetSessionId: record.targetSessionId,
    sourceSessionId: record.sourceSessionId,
    text: record.text,
  })
  if (typeof record.expiresAt !== 'number' || !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= 0) {
    throw new TypeError(`${label}: expiresAt must be a positive integer epoch-ms timestamp`)
  }
  return { ...request, expiresAt: record.expiresAt }
}

/** Validate one main-Client acknowledgement outcome. */
export function parsePiTuiCompanionDraftAckOutcome(value: unknown): CompanionDraftInsertAckOutcome {
  if (typeof value !== 'string' || !(ACK_OUTCOMES as readonly string[]).includes(value)) {
    throw new TypeError(
      `piTuiCompanionDraft ack outcome: expected one of ${ACK_OUTCOMES.join('|')}`,
    )
  }
  return value as CompanionDraftInsertAckOutcome
}

/** Validate and detach one `insertQuote` result envelope. */
export function parsePiTuiCompanionDraftInsertResult(value: unknown): CompanionDraftInsertResult {
  const label = 'piTuiCompanionDraft insertQuote result'
  const record = recordOf(value, label)
  exactKeys(record, ['outcome'], label)
  if (typeof record.outcome !== 'string' || !(INSERT_OUTCOMES as readonly string[]).includes(record.outcome)) {
    throw new TypeError(
      `${label}: outcome must be one of ${INSERT_OUTCOMES.join('|')}`,
    )
  }
  return { outcome: record.outcome as CompanionDraftInsertOutcome }
}

const INSERT_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_COMPANION_DRAFT_NAMESPACE}:insert`,
  create: () => ({ parse: parsePiTuiCompanionDraftInsert }),
  decode: parsePiTuiCompanionDraftInsert,
}

const FRAME_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_COMPANION_DRAFT_NAMESPACE}:frame`,
  create: () => ({ parse: parsePiTuiCompanionDraftFrameStrict }),
  decode: parsePiTuiCompanionDraftFrameStrict,
}

const REQUEST_ID_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_COMPANION_DRAFT_NAMESPACE}:requestId`,
  create: () => ({ parse: (value: unknown) => parseIdentifier(value, 'piTuiCompanionDraft requestId') }),
  decode: (value: unknown) => parseIdentifier(value, 'piTuiCompanionDraft requestId'),
}

const ACK_OUTCOME_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_COMPANION_DRAFT_NAMESPACE}:ackOutcome`,
  create: () => ({ parse: parsePiTuiCompanionDraftAckOutcome }),
  decode: parsePiTuiCompanionDraftAckOutcome,
}

const INSERT_RESULT_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_COMPANION_DRAFT_NAMESPACE}:insertResult`,
  create: () => ({ parse: parsePiTuiCompanionDraftInsertResult }),
  decode: parsePiTuiCompanionDraftInsertResult,
}

/** The empty success result of `ack`. */
const VOID_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_COMPANION_DRAFT_NAMESPACE}:void`,
  create: () => ({
    parse: (value: unknown): void => {
      if (value !== undefined && value !== null) {
        throw new TypeError('piTuiCompanionDraft: the result must be empty')
      }
      return undefined
    },
  }),
  decode: (value: unknown): void => {
    if (value !== undefined && value !== null) {
      throw new TypeError('piTuiCompanionDraft: the result must be empty')
    }
    return undefined
  },
}

export const PI_TUI_COMPANION_DRAFT_WATCH: InvocationDescriptor = {
  id: PI_TUI_COMPANION_DRAFT_WATCH_ENDPOINT,
  service: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  namespace: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  method: 'watch',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [],
  cancellation: { parameter: 'signal' },
  result: FRAME_CODEC,
}

export const PI_TUI_COMPANION_DRAFT_ACK: InvocationDescriptor = {
  id: PI_TUI_COMPANION_DRAFT_ACK_ENDPOINT,
  service: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  namespace: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  method: 'ack',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'requestId', wire: 'requestId', source: 'json', codec: REQUEST_ID_CODEC },
    { name: 'outcome', wire: 'outcome', source: 'json', codec: ACK_OUTCOME_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: VOID_CODEC,
}

export const PI_TUI_COMPANION_DRAFT_INSERT_QUOTE: InvocationDescriptor = {
  id: PI_TUI_COMPANION_DRAFT_INSERT_QUOTE_ENDPOINT,
  service: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  namespace: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  method: 'insertQuote',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'request', wire: 'request', source: 'json', codec: INSERT_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: INSERT_RESULT_CODEC,
}

const REMOTE_LEASE_ID_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_COMPANION_DRAFT_NAMESPACE}:remoteLeaseId`,
  create: () => ({ parse: parsePiTuiRemoteLeaseId }),
  decode: parsePiTuiRemoteLeaseId,
}

/** Lease-aware main watcher: the exact lease replaces the Peer-wide target. */
export const PI_TUI_COMPANION_DRAFT_WATCH_REMOTE: InvocationDescriptor = {
  id: PI_TUI_COMPANION_DRAFT_WATCH_REMOTE_ENDPOINT,
  service: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  namespace: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  method: 'watchRemote',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'leaseId', wire: 'leaseId', source: 'json', codec: REMOTE_LEASE_ID_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: FRAME_CODEC,
}

/** Lease-aware main Client acknowledgement: only the exact pending target's
 *  current lease may claim it (a same-Peer second window cannot). */
export const PI_TUI_COMPANION_DRAFT_ACK_REMOTE: InvocationDescriptor = {
  id: PI_TUI_COMPANION_DRAFT_ACK_REMOTE_ENDPOINT,
  service: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  namespace: PI_TUI_COMPANION_DRAFT_NAMESPACE,
  method: 'ackRemote',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'leaseId', wire: 'leaseId', source: 'json', codec: REMOTE_LEASE_ID_CODEC },
    { name: 'requestId', wire: 'requestId', source: 'json', codec: REQUEST_ID_CODEC },
    { name: 'outcome', wire: 'outcome', source: 'json', codec: ACK_OUTCOME_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: VOID_CODEC,
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    'piTuiCompanionDraft/watch': (
      signal?: AbortSignal,
    ) => PiTuiCompanionDraftWatchCall
    'piTuiCompanionDraft/ack': (
      requestId: string,
      outcome: CompanionDraftInsertAckOutcome,
      signal?: AbortSignal,
    ) => Promise<PiTuiCompanionDraftAckCall>
    'piTuiCompanionDraft/insertQuote': (
      request: CompanionDraftInsertRequest,
      signal?: AbortSignal,
    ) => Promise<PiTuiCompanionDraftInsertQuoteCall>
    'piTuiCompanionDraft/watchRemote': (
      leaseId: string,
      signal?: AbortSignal,
    ) => PiTuiCompanionDraftWatchCall
    'piTuiCompanionDraft/ackRemote': (
      leaseId: string,
      requestId: string,
      outcome: CompanionDraftInsertAckOutcome,
      signal?: AbortSignal,
    ) => Promise<PiTuiCompanionDraftAckCall>
  }

  interface TypertRemoteNamespaceMap {
    'piTuiCompanionDraft': {
      watch(signal?: AbortSignal): PiTuiCompanionDraftWatchCall
      ack(
        requestId: string,
        outcome: CompanionDraftInsertAckOutcome,
        signal?: AbortSignal,
      ): Promise<PiTuiCompanionDraftAckCall>
      insertQuote(
        request: CompanionDraftInsertRequest,
        signal?: AbortSignal,
      ): Promise<PiTuiCompanionDraftInsertQuoteCall>
      watchRemote(leaseId: string, signal?: AbortSignal): PiTuiCompanionDraftWatchCall
      ackRemote(
        leaseId: string,
        requestId: string,
        outcome: CompanionDraftInsertAckOutcome,
        signal?: AbortSignal,
      ): Promise<PiTuiCompanionDraftAckCall>
    }
  }
}
