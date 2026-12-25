/**
 * The private `piTuiSessionAllocation` Remote contract (RBS daemon blank
 * allocation): the ONE Host-owned atomic allocation/reservation authority for
 * Daemon TUI main-surface Session occupancy.
 *
 * ```text
 * endpoint   @xmoon76/dsh-pi-tui#piTuiSessionAllocation/allocate
 * endpoint   @xmoon76/dsh-pi-tui#piTuiSessionAllocation/reserve
 * endpoint   @xmoon76/dsh-pi-tui#piTuiSessionAllocation/sync
 * service    piTuiSessionAllocation   (Host Cordis service key)
 * namespace  piTuiSessionAllocation   (wire namespace)
 *
 * allocate(ClaimCut & workspace-new|fresh) -> { sessionId, claimId, requestedSessionId? }
 * reserve(ClaimCut & { sessionId, handoff? }) -> { sessionId, claimId }
 * sync(ClaimCut) -> void
 * ```
 *
 * The wire carries ONLY detached facts: one kernel process identity (the
 * existing lifecycle observation, never a credential), a monotonic Client
 * revision, the exact claim tokens that Client still holds, the official
 * Workspace identity, an optional preset and the ordered blank-candidate ids.
 * It never carries a Session/Agent object, a Host path, a draft, a preset
 * roster or a client-chosen owner/claim. The Host derives the handoff parent
 * from the real kernel parent relationship; no request field names it.
 *
 * `claimId` is the successful acquisition's revision and is valid only for the
 * exact process birth (pid + kernel birth facts). A rejection is a typed
 * `RemoteError` with a closed code vocabulary; official Host create failures
 * keep their own code/details unchanged.
 *
 * Read the feature contract in
 * `docs/architecture/host-client.md` (Session boundary / local protocol).
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-session-allocation-contract
 */

import type {
  InvocationDescriptor,
  RemoteResult,
  TypertCodec,
} from '@deepseek-ai/dsh-typert-protocol'
import type {
  DarwinKernelProcessIdentity,
  KernelProcessIdentity,
  LinuxKernelProcessIdentity,
  Win32KernelProcessIdentity,
} from '../native-process/identity.ts'
import { parsePiTuiRemoteLeaseId } from './pi-tui-remote-client-contract.ts'

/** The npm package that owns the private Remote methods. */
export const PI_TUI_SESSION_ALLOCATION_PACKAGE = '@xmoon76/dsh-pi-tui'

/** The wire namespace (and Host Cordis service key) of the private service. */
export const PI_TUI_SESSION_ALLOCATION_NAMESPACE = 'piTuiSessionAllocation'

/** The allocate endpoint's stable identity. */
export const PI_TUI_SESSION_ALLOCATION_ALLOCATE_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiSessionAllocation/allocate'

/** The reserve endpoint's stable identity. */
export const PI_TUI_SESSION_ALLOCATION_RESERVE_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiSessionAllocation/reserve'

/** The sync endpoint's stable identity. */
export const PI_TUI_SESSION_ALLOCATION_SYNC_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiSessionAllocation/sync'

/** The lease-aware allocate endpoint's stable identity. */
export const PI_TUI_SESSION_ALLOCATION_ALLOCATE_REMOTE_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiSessionAllocation/allocateRemote'

/** The lease-aware reserve endpoint's stable identity. */
export const PI_TUI_SESSION_ALLOCATION_RESERVE_REMOTE_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiSessionAllocation/reserveRemote'

/** The lease-aware sync endpoint's stable identity. */
export const PI_TUI_SESSION_ALLOCATION_SYNC_REMOTE_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiSessionAllocation/syncRemote'

/** The closed Host refusal vocabulary. Every one is a PROVEN pre-create or
 *  pre-transfer refusal: no official Session create/reserve happened. */
export type PiTuiSessionAllocationRefusalCode =
  /** The authenticated caller is not an Owner peer, its claim identity does
   *  not match a live kernel process birth, or the service scope is stopping. */
  | 'session/allocation-owner-invalid'
  /** The request revision is not newer than this process's high-water mark. */
  | 'session/allocation-stale'
  /** A `keep` token was never successfully acquired by this process. */
  | 'session/allocation-claim-invalid'
  /** The named fresh Session identity is claimed by another live process. */
  | 'session/allocation-occupied'
  /** The reexec handoff parent/child relationship or claim is not provable. */
  | 'session/allocation-handoff-invalid'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'session/allocation-owner-invalid': { readonly reason?: string }
    'session/allocation-stale': { readonly revision?: number }
    'session/allocation-claim-invalid': { readonly revision?: number }
    'session/allocation-occupied': { readonly sessionId?: string }
    'session/allocation-handoff-invalid': { readonly reason?: string }
  }
}

/** One exact process's claim cut: who is calling, at which monotonic revision,
 *  and which exact claim tokens it still holds. */
export interface SessionAllocationClaimCut {
  readonly identity: KernelProcessIdentity
  /** Positive safe integer, strictly increasing per process. */
  readonly revision: number
  /** Exact claim ids (acquisition revisions) this process still holds. */
  readonly keep: readonly number[]
}

/** One atomic automatic allocation intent. */
export type SessionAllocationAllocate =
  | (SessionAllocationClaimCut & {
      readonly kind: 'workspace-new'
      readonly workspaceId: string
      readonly agentPreset?: string
      /** Every original eligible blank candidate, in the original order. Empty
       *  is legal: the Host then creates one fresh Session. */
      readonly candidateIds: readonly string[]
    })
  | (SessionAllocationClaimCut & {
      readonly kind: 'fresh'
      readonly workspaceId: string
      readonly agentPreset?: string
      /** The pre-generated named fresh identity. */
      readonly sessionId: string
    })

/** One explicit main-surface reservation (select/open this exact Session). */
export interface SessionAllocationReserve extends SessionAllocationClaimCut {
  readonly sessionId: string
  /** True only for a real reexec child restore. The Host proves the real
   *  parent/child kernel relationship and the parent's claim on `sessionId`;
   *  no ordinary `--session`/`-c` launch may use this. */
  readonly handoff?: true
}

/** One successful allocation: the ACTUAL Host identity and its claim token. */
export interface SessionAllocationAllocated {
  readonly sessionId: string
  readonly claimId: number
  /** The candidate this allocation named to the official create, when any.
   *  Correlation only: it is never proof of the actual created identity. */
  readonly requestedSessionId?: string
}

/** One successful explicit reservation. */
export interface SessionAllocationReserved {
  readonly sessionId: string
  readonly claimId: number
}

/** One remote Lease's claim cut: the exact lease, revision and kept tokens.
 *  It NEVER carries a kernel process identity — a remote Client has no
 *  authoritative local process birth on the Host. */
export interface SessionAllocationRemoteClaimCut {
  readonly leaseId: string
  readonly revision: number
  readonly keep: readonly number[]
}

/** One remote atomic automatic allocation intent. */
export type SessionAllocationRemoteAllocate =
  | (SessionAllocationRemoteClaimCut & {
      readonly kind: 'workspace-new'
      readonly workspaceId: string
      readonly agentPreset?: string
      readonly candidateIds: readonly string[]
    })
  | (SessionAllocationRemoteClaimCut & {
      readonly kind: 'fresh'
      readonly workspaceId: string
      readonly agentPreset?: string
      readonly sessionId: string
    })

/** One remote explicit main-surface reservation (no handoff on remote). */
export interface SessionAllocationRemoteReserve extends SessionAllocationRemoteClaimCut {
  readonly sessionId: string
}

/** One successful remote allocation: the ACTUAL Host identity, the optional
 *  claim token (present ONLY when the captured lease was still current when
 *  the create settled) and the requested candidate correlation. */
export interface SessionAllocationRemoteAllocated {
  readonly sessionId: string
  readonly claimId?: number
  readonly requestedSessionId?: string
}

/** The wire result envelopes as the Client generated Remote receives them. */
export type PiTuiSessionAllocationAllocateCall = RemoteResult<SessionAllocationAllocated>
export type PiTuiSessionAllocationReserveCall = RemoteResult<SessionAllocationReserved>
export type PiTuiSessionAllocationSyncCall = RemoteResult<void>
export type PiTuiSessionAllocationAllocateRemoteCall = RemoteResult<SessionAllocationRemoteAllocated>
export type PiTuiSessionAllocationReserveRemoteCall = RemoteResult<SessionAllocationReserved>
export type PiTuiSessionAllocationSyncRemoteCall = RemoteResult<void>

/** The mounted Client namespace slice this adapter consumes. */
export interface PiTuiSessionAllocationNamespace {
  allocate(
    request: SessionAllocationAllocate,
    signal?: AbortSignal,
  ): Promise<PiTuiSessionAllocationAllocateCall>
  reserve(
    request: SessionAllocationReserve,
    signal?: AbortSignal,
  ): Promise<PiTuiSessionAllocationReserveCall>
  sync(
    request: SessionAllocationClaimCut,
    signal?: AbortSignal,
  ): Promise<PiTuiSessionAllocationSyncCall>
  allocateRemote(
    request: SessionAllocationRemoteAllocate,
    signal?: AbortSignal,
  ): Promise<PiTuiSessionAllocationAllocateRemoteCall>
  reserveRemote(
    request: SessionAllocationRemoteReserve,
    signal?: AbortSignal,
  ): Promise<PiTuiSessionAllocationReserveRemoteCall>
  syncRemote(
    request: SessionAllocationRemoteClaimCut,
    signal?: AbortSignal,
  ): Promise<PiTuiSessionAllocationSyncRemoteCall>
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    'piTuiSessionAllocation/allocate': (
      request: SessionAllocationAllocate,
      signal?: AbortSignal,
    ) => Promise<PiTuiSessionAllocationAllocateCall>
    'piTuiSessionAllocation/reserve': (
      request: SessionAllocationReserve,
      signal?: AbortSignal,
    ) => Promise<PiTuiSessionAllocationReserveCall>
    'piTuiSessionAllocation/sync': (
      request: SessionAllocationClaimCut,
      signal?: AbortSignal,
    ) => Promise<PiTuiSessionAllocationSyncCall>
    'piTuiSessionAllocation/allocateRemote': (
      request: SessionAllocationRemoteAllocate,
      signal?: AbortSignal,
    ) => Promise<PiTuiSessionAllocationAllocateRemoteCall>
    'piTuiSessionAllocation/reserveRemote': (
      request: SessionAllocationRemoteReserve,
      signal?: AbortSignal,
    ) => Promise<PiTuiSessionAllocationReserveRemoteCall>
    'piTuiSessionAllocation/syncRemote': (
      request: SessionAllocationRemoteClaimCut,
      signal?: AbortSignal,
    ) => Promise<PiTuiSessionAllocationSyncRemoteCall>
  }

  interface TypertRemoteNamespaceMap {
    'piTuiSessionAllocation': {
      allocate: (
        request: SessionAllocationAllocate,
        signal?: AbortSignal,
      ) => Promise<PiTuiSessionAllocationAllocateCall>
      reserve: (
        request: SessionAllocationReserve,
        signal?: AbortSignal,
      ) => Promise<PiTuiSessionAllocationReserveCall>
      sync: (
        request: SessionAllocationClaimCut,
        signal?: AbortSignal,
      ) => Promise<PiTuiSessionAllocationSyncCall>
      allocateRemote: (
        request: SessionAllocationRemoteAllocate,
        signal?: AbortSignal,
      ) => Promise<PiTuiSessionAllocationAllocateRemoteCall>
      reserveRemote: (
        request: SessionAllocationRemoteReserve,
        signal?: AbortSignal,
      ) => Promise<PiTuiSessionAllocationReserveRemoteCall>
      syncRemote: (
        request: SessionAllocationRemoteClaimCut,
        signal?: AbortSignal,
      ) => Promise<PiTuiSessionAllocationSyncRemoteCall>
    }
  }
}

const IDENTITY_LABEL = 'piTuiSessionAllocation identity'
const CUT_LABEL = 'piTuiSessionAllocation claim cut'
const ALLOCATE_LABEL = 'piTuiSessionAllocation allocate request'
const RESERVE_LABEL = 'piTuiSessionAllocation reserve request'
const ALLOCATED_LABEL = 'piTuiSessionAllocation allocate result'
const RESERVED_LABEL = 'piTuiSessionAllocation reserve result'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new TypeError(`${label}: the value must be an object`)
  return value
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new TypeError(`${label}: unexpected field ${JSON.stringify(key)}`)
  }
}

function requiredKeys(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) throw new TypeError(`${label}: missing field ${JSON.stringify(key)}`)
  }
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') throw new TypeError(`${label}: expected a non-empty string`)
  return value
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label}: expected a positive safe integer`)
  }
  return value
}

function nonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label}: expected a non-negative safe integer`)
  }
  return value
}

function decimalString(value: unknown, label: string): string {
  const text = nonEmptyString(value, label)
  if (!/^\d+$/u.test(text)) throw new TypeError(`${label}: expected a decimal string`)
  return text
}

function exactString(value: unknown, label: string): string {
  return nonEmptyString(value, label)
}

/** Validate one wire kernel process identity (exact platform-birth fields). */
export function parseSessionAllocationIdentity(value: unknown): KernelProcessIdentity {
  const record = recordOf(value, IDENTITY_LABEL)
  const pid = positiveSafeInteger(record.pid, `${IDENTITY_LABEL} pid`)
  if (record.platform === 'linux') {
    exactKeys(record, ['platform', 'pid', 'startTicks', 'ppid', 'pgid', 'sid', 'state'], IDENTITY_LABEL)
    const state = nonEmptyString(record.state, `${IDENTITY_LABEL} state`)
    if (!/^[A-Za-z]$/u.test(state)) throw new TypeError(`${IDENTITY_LABEL}: expected one task-state letter`)
    const identity: LinuxKernelProcessIdentity = {
      platform: 'linux',
      pid,
      startTicks: decimalString(record.startTicks, `${IDENTITY_LABEL} startTicks`),
      ppid: nonNegativeSafeInteger(record.ppid, `${IDENTITY_LABEL} ppid`),
      pgid: nonNegativeSafeInteger(record.pgid, `${IDENTITY_LABEL} pgid`),
      sid: nonNegativeSafeInteger(record.sid, `${IDENTITY_LABEL} sid`),
      state,
    }
    return identity
  }
  if (record.platform === 'darwin') {
    exactKeys(record, [
      'platform', 'pid', 'bootUUID', 'uniqueId', 'parentUniqueId', 'processUUID',
      'startSec', 'startUsec', 'ppid', 'pgid', 'sid', 'uid', 'state',
    ], IDENTITY_LABEL)
    const identity: DarwinKernelProcessIdentity = {
      platform: 'darwin',
      pid,
      bootUUID: exactString(record.bootUUID, `${IDENTITY_LABEL} bootUUID`),
      uniqueId: decimalString(record.uniqueId, `${IDENTITY_LABEL} uniqueId`),
      parentUniqueId: decimalString(record.parentUniqueId, `${IDENTITY_LABEL} parentUniqueId`),
      processUUID: exactString(record.processUUID, `${IDENTITY_LABEL} processUUID`),
      startSec: decimalString(record.startSec, `${IDENTITY_LABEL} startSec`),
      startUsec: decimalString(record.startUsec, `${IDENTITY_LABEL} startUsec`),
      ppid: nonNegativeSafeInteger(record.ppid, `${IDENTITY_LABEL} ppid`),
      pgid: nonNegativeSafeInteger(record.pgid, `${IDENTITY_LABEL} pgid`),
      sid: nonNegativeSafeInteger(record.sid, `${IDENTITY_LABEL} sid`),
      uid: nonNegativeSafeInteger(record.uid, `${IDENTITY_LABEL} uid`),
      state: nonNegativeSafeInteger(record.state, `${IDENTITY_LABEL} state`),
    }
    return identity
  }
  if (record.platform === 'win32') {
    exactKeys(record, ['platform', 'pid', 'ownerSid', 'creationFiletime'], IDENTITY_LABEL)
    const identity: Win32KernelProcessIdentity = {
      platform: 'win32',
      pid,
      ownerSid: exactString(record.ownerSid, `${IDENTITY_LABEL} ownerSid`),
      creationFiletime: decimalString(record.creationFiletime, `${IDENTITY_LABEL} creationFiletime`),
    }
    return identity
  }
  throw new TypeError(`${IDENTITY_LABEL}: unknown platform ${JSON.stringify(record.platform)}`)
}

/** Validate one monotonic claim cut and detach it from the wire record. */
export function parseSessionAllocationClaimCut(
  value: unknown,
  label = CUT_LABEL,
): SessionAllocationClaimCut {
  const record = recordOf(value, label)
  exactKeys(record, ['identity', 'revision', 'keep'], label)
  requiredKeys(record, ['identity', 'revision', 'keep'], label)
  const keep = record.keep
  if (!Array.isArray(keep)) throw new TypeError(`${label}: keep must be an array`)
  const tokens: number[] = []
  for (const token of keep) {
    const parsed = positiveSafeInteger(token, `${label} keep token`)
    if (tokens.includes(parsed)) throw new TypeError(`${label}: keep contains a duplicate token`)
    tokens.push(parsed)
  }
  return {
    identity: parseSessionAllocationIdentity(record.identity),
    revision: positiveSafeInteger(record.revision, `${label} revision`),
    keep: tokens,
  }
}

function parseCandidateIds(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new TypeError(`${label}: candidateIds must be an array`)
  const ids: string[] = []
  for (const candidate of value) {
    const id = nonEmptyString(candidate, `${label} candidate id`)
    if (ids.includes(id)) throw new TypeError(`${label}: candidateIds contains a duplicate id`)
    ids.push(id)
  }
  return ids
}

/** Validate and detach one `allocate` request. */
export function parseSessionAllocationAllocate(value: unknown): SessionAllocationAllocate {
  const record = recordOf(value, ALLOCATE_LABEL)
  requiredKeys(record, ['kind', 'workspaceId'], ALLOCATE_LABEL)
  const workspaceId = nonEmptyString(record.workspaceId, `${ALLOCATE_LABEL} workspaceId`)
  const agentPreset = record.agentPreset === undefined
    ? undefined
    : nonEmptyString(record.agentPreset, `${ALLOCATE_LABEL} agentPreset`)
  const cut = parseSessionAllocationClaimCut({
    identity: record.identity,
    revision: record.revision,
    keep: record.keep,
  }, ALLOCATE_LABEL)
  if (record.kind === 'workspace-new') {
    exactKeys(record, ['kind', 'identity', 'revision', 'keep', 'workspaceId', 'agentPreset', 'candidateIds'], ALLOCATE_LABEL)
    return {
      ...cut,
      kind: 'workspace-new',
      workspaceId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      candidateIds: parseCandidateIds(record.candidateIds, ALLOCATE_LABEL),
    }
  }
  if (record.kind === 'fresh') {
    exactKeys(record, ['kind', 'identity', 'revision', 'keep', 'workspaceId', 'agentPreset', 'sessionId'], ALLOCATE_LABEL)
    return {
      ...cut,
      kind: 'fresh',
      workspaceId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      sessionId: nonEmptyString(record.sessionId, `${ALLOCATE_LABEL} sessionId`),
    }
  }
  throw new TypeError(`${ALLOCATE_LABEL}: unknown kind ${JSON.stringify(record.kind)}`)
}

/** Validate and detach one `reserve` request. */
export function parseSessionAllocationReserve(value: unknown): SessionAllocationReserve {
  const record = recordOf(value, RESERVE_LABEL)
  exactKeys(record, ['identity', 'revision', 'keep', 'sessionId', 'handoff'], RESERVE_LABEL)
  requiredKeys(record, ['identity', 'revision', 'keep', 'sessionId'], RESERVE_LABEL)
  const cut = parseSessionAllocationClaimCut({
    identity: record.identity,
    revision: record.revision,
    keep: record.keep,
  }, RESERVE_LABEL)
  const handoff = record.handoff === undefined ? undefined : record.handoff
  if (handoff !== undefined && handoff !== true) {
    throw new TypeError(`${RESERVE_LABEL}: handoff must be true when present`)
  }
  return {
    ...cut,
    sessionId: nonEmptyString(record.sessionId, `${RESERVE_LABEL} sessionId`),
    ...(handoff === true ? { handoff: true as const } : {}),
  }
}

/** Validate and detach one `allocate` result. */
export function parseSessionAllocationAllocated(value: unknown): SessionAllocationAllocated {
  const record = recordOf(value, ALLOCATED_LABEL)
  exactKeys(record, ['sessionId', 'claimId', 'requestedSessionId'], ALLOCATED_LABEL)
  requiredKeys(record, ['sessionId', 'claimId'], ALLOCATED_LABEL)
  const requested = record.requestedSessionId === undefined
    ? undefined
    : nonEmptyString(record.requestedSessionId, `${ALLOCATED_LABEL} requestedSessionId`)
  return {
    sessionId: nonEmptyString(record.sessionId, `${ALLOCATED_LABEL} sessionId`),
    claimId: positiveSafeInteger(record.claimId, `${ALLOCATED_LABEL} claimId`),
    ...(requested === undefined ? {} : { requestedSessionId: requested }),
  }
}

/** Validate and detach one `reserve` result. */
export function parseSessionAllocationReserved(value: unknown): SessionAllocationReserved {
  const record = recordOf(value, RESERVED_LABEL)
  exactKeys(record, ['sessionId', 'claimId'], RESERVED_LABEL)
  requiredKeys(record, ['sessionId', 'claimId'], RESERVED_LABEL)
  return {
    sessionId: nonEmptyString(record.sessionId, `${RESERVED_LABEL} sessionId`),
    claimId: positiveSafeInteger(record.claimId, `${RESERVED_LABEL} claimId`),
  }
}

const IDENTITY_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:identity`,
  create: () => ({ parse: parseSessionAllocationIdentity }),
  decode: parseSessionAllocationIdentity,
}

const CLAIM_CUT_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:claimCut`,
  create: () => ({ parse: parseSessionAllocationClaimCut }),
  decode: parseSessionAllocationClaimCut,
}

const ALLOCATE_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:allocate`,
  create: () => ({ parse: parseSessionAllocationAllocate }),
  decode: parseSessionAllocationAllocate,
}

const RESERVE_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:reserve`,
  create: () => ({ parse: parseSessionAllocationReserve }),
  decode: parseSessionAllocationReserve,
}

const ALLOCATED_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:allocated`,
  create: () => ({ parse: parseSessionAllocationAllocated }),
  decode: parseSessionAllocationAllocated,
}

const RESERVED_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:reserved`,
  create: () => ({ parse: parseSessionAllocationReserved }),
  decode: parseSessionAllocationReserved,
}

/** The success shape of `sync`: the official empty result, nothing else. */
const VOID_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:void`,
  create: () => ({
    parse: (value: unknown): void => {
      if (value !== undefined && value !== null) {
        throw new TypeError('piTuiSessionAllocation: the result must be empty')
      }
      return undefined
    },
  }),
  decode: (value: unknown): void => {
    if (value !== undefined && value !== null) {
      throw new TypeError('piTuiSessionAllocation: the result must be empty')
    }
    return undefined
  },
}

/** The ONE shared `allocate` descriptor both contributions derive from. */
export const PI_TUI_SESSION_ALLOCATION_ALLOCATE: InvocationDescriptor = {
  id: PI_TUI_SESSION_ALLOCATION_ALLOCATE_ENDPOINT,
  service: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  namespace: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  method: 'allocate',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'request', wire: 'request', source: 'json', codec: ALLOCATE_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: ALLOCATED_CODEC,
}

/** The ONE shared `reserve` descriptor both contributions derive from. */
export const PI_TUI_SESSION_ALLOCATION_RESERVE: InvocationDescriptor = {
  id: PI_TUI_SESSION_ALLOCATION_RESERVE_ENDPOINT,
  service: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  namespace: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  method: 'reserve',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'request', wire: 'request', source: 'json', codec: RESERVE_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: RESERVED_CODEC,
}

/** The ONE shared `sync` descriptor both contributions derive from. */
export const PI_TUI_SESSION_ALLOCATION_SYNC: InvocationDescriptor = {
  id: PI_TUI_SESSION_ALLOCATION_SYNC_ENDPOINT,
  service: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  namespace: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  method: 'sync',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'request', wire: 'request', source: 'json', codec: CLAIM_CUT_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: VOID_CODEC,
}

/** Validate and detach one remote Lease claim cut. */
export function parseSessionAllocationRemoteClaimCut(
  value: unknown,
  label = 'piTuiSessionAllocation remote claim cut',
): SessionAllocationRemoteClaimCut {
  const record = recordOf(value, label)
  exactKeys(record, ['leaseId', 'revision', 'keep'], label)
  requiredKeys(record, ['leaseId', 'revision', 'keep'], label)
  const keep = record.keep
  if (!Array.isArray(keep)) throw new TypeError(`${label}: keep must be an array`)
  const tokens: number[] = []
  for (const token of keep) {
    const parsed = positiveSafeInteger(token, `${label} keep token`)
    if (tokens.includes(parsed)) throw new TypeError(`${label}: keep contains a duplicate token`)
    tokens.push(parsed)
  }
  return {
    leaseId: parsePiTuiRemoteLeaseId(record.leaseId),
    revision: positiveSafeInteger(record.revision, `${label} revision`),
    keep: tokens,
  }
}

/** Validate and detach one remote `allocate` request. */
export function parseSessionAllocationRemoteAllocate(value: unknown): SessionAllocationRemoteAllocate {
  const label = 'piTuiSessionAllocation remote allocate request'
  const record = recordOf(value, label)
  requiredKeys(record, ['kind', 'workspaceId'], label)
  const workspaceId = nonEmptyString(record.workspaceId, `${label} workspaceId`)
  const agentPreset = record.agentPreset === undefined
    ? undefined
    : nonEmptyString(record.agentPreset, `${label} agentPreset`)
  const cut = parseSessionAllocationRemoteClaimCut({
    leaseId: record.leaseId,
    revision: record.revision,
    keep: record.keep,
  }, label)
  if (record.kind === 'workspace-new') {
    exactKeys(record, ['kind', 'leaseId', 'revision', 'keep', 'workspaceId', 'agentPreset', 'candidateIds'], label)
    return {
      ...cut,
      kind: 'workspace-new',
      workspaceId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      candidateIds: parseCandidateIds(record.candidateIds, label),
    }
  }
  if (record.kind === 'fresh') {
    exactKeys(record, ['kind', 'leaseId', 'revision', 'keep', 'workspaceId', 'agentPreset', 'sessionId'], label)
    return {
      ...cut,
      kind: 'fresh',
      workspaceId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      sessionId: nonEmptyString(record.sessionId, `${label} sessionId`),
    }
  }
  throw new TypeError(`${label}: unknown kind ${JSON.stringify(record.kind)}`)
}

/** Validate and detach one remote `reserve` request (handoff is not a remote
 *  path: an unknown field is rejected by the strict codec). */
export function parseSessionAllocationRemoteReserve(value: unknown): SessionAllocationRemoteReserve {
  const label = 'piTuiSessionAllocation remote reserve request'
  const record = recordOf(value, label)
  exactKeys(record, ['leaseId', 'revision', 'keep', 'sessionId'], label)
  requiredKeys(record, ['leaseId', 'revision', 'keep', 'sessionId'], label)
  return {
    ...parseSessionAllocationRemoteClaimCut({
      leaseId: record.leaseId,
      revision: record.revision,
      keep: record.keep,
    }, label),
    sessionId: nonEmptyString(record.sessionId, `${label} sessionId`),
  }
}

/** Validate and detach one remote allocation receipt: the claim token is
 *  optional because the Host may have created the Session after the exact
 *  lease was invalidated. */
export function parseSessionAllocationRemoteAllocated(value: unknown): SessionAllocationRemoteAllocated {
  const label = 'piTuiSessionAllocation remote allocate result'
  const record = recordOf(value, label)
  exactKeys(record, ['sessionId', 'claimId', 'requestedSessionId'], label)
  requiredKeys(record, ['sessionId'], label)
  const requested = record.requestedSessionId === undefined
    ? undefined
    : nonEmptyString(record.requestedSessionId, `${label} requestedSessionId`)
  return {
    sessionId: nonEmptyString(record.sessionId, `${label} sessionId`),
    ...(record.claimId === undefined ? {} : { claimId: positiveSafeInteger(record.claimId, `${label} claimId`) }),
    ...(requested === undefined ? {} : { requestedSessionId: requested }),
  }
}

const REMOTE_CLAIM_CUT_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:remoteClaimCut`,
  create: () => ({ parse: parseSessionAllocationRemoteClaimCut }),
  decode: parseSessionAllocationRemoteClaimCut,
}

const REMOTE_ALLOCATE_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:allocateRemote`,
  create: () => ({ parse: parseSessionAllocationRemoteAllocate }),
  decode: parseSessionAllocationRemoteAllocate,
}

const REMOTE_RESERVE_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:reserveRemote`,
  create: () => ({ parse: parseSessionAllocationRemoteReserve }),
  decode: parseSessionAllocationRemoteReserve,
}

const REMOTE_ALLOCATED_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SESSION_ALLOCATION_NAMESPACE}:remoteAllocated`,
  create: () => ({ parse: parseSessionAllocationRemoteAllocated }),
  decode: parseSessionAllocationRemoteAllocated,
}

/** The ONE shared lease-aware `allocateRemote` descriptor. */
export const PI_TUI_SESSION_ALLOCATION_ALLOCATE_REMOTE: InvocationDescriptor = {
  id: PI_TUI_SESSION_ALLOCATION_ALLOCATE_REMOTE_ENDPOINT,
  service: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  namespace: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  method: 'allocateRemote',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'request', wire: 'request', source: 'json', codec: REMOTE_ALLOCATE_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: REMOTE_ALLOCATED_CODEC,
}

/** The ONE shared lease-aware `reserveRemote` descriptor. */
export const PI_TUI_SESSION_ALLOCATION_RESERVE_REMOTE: InvocationDescriptor = {
  id: PI_TUI_SESSION_ALLOCATION_RESERVE_REMOTE_ENDPOINT,
  service: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  namespace: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  method: 'reserveRemote',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'request', wire: 'request', source: 'json', codec: REMOTE_RESERVE_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: RESERVED_CODEC,
}

/** The ONE shared lease-aware `syncRemote` descriptor. */
export const PI_TUI_SESSION_ALLOCATION_SYNC_REMOTE: InvocationDescriptor = {
  id: PI_TUI_SESSION_ALLOCATION_SYNC_REMOTE_ENDPOINT,
  service: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  namespace: PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  method: 'syncRemote',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'request', wire: 'request', source: 'json', codec: REMOTE_CLAIM_CUT_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: VOID_CODEC,
}
