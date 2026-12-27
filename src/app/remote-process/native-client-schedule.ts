/**
 * Native Client Host Schedule management: detached public DTOs and the
 * validation/mapping for the ONE mounted official generated `schedule`
 * namespace.
 *
 * Reads reuse the root admission/finalization primitives and never activate a
 * target Session. Writes dispatch the official generated create/edit/run once
 * and classify its settlement truthfully: value-level refusals inside an outer
 * `RemoteResult.ok` stay `rejected`. `runSchedule` is a delivery admission,
 * never a Turn terminal. Deletion and the `schedule/changed` stream are outside
 * this surface.
 */
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  NativeAdmissionResult,
  NativeCancellableReadResult,
  NativeClosedFailure,
  NativeMutationFailure,
  NativeMutationResult,
  NativeNotDispatchedFailure,
  NativeReadFailure,
  NativeReadOptions,
  NativeReadResult,
  NativeRejectedFailure,
  NativeUnavailableFailure,
  NativeUnsupportedFailure,
  NativeUnknownFailure,
} from './native-client.ts'
import { abortable } from './native-client-operations.ts'
import { recordOf } from './native-client-window.ts'
import {
  isRemoteCancellation,
  remoteFailureCode,
  remoteFailureMessage,
} from '../../runtime/remote/write-failure.ts'
import { GATEWAY_PRE_INVOCATION_CODES } from '../../runtime/write-outcome.ts'

export interface NativeScheduleDeliveryLimits {
  readonly newSessionIntervalSeconds: number
}

export interface NativeScheduleDailyInput {
  readonly time: string
  readonly time_zone: string
}

export interface NativeScheduleWeeklyInput {
  readonly time: string
  readonly time_zone: string
  readonly weekdays: readonly number[]
}

export interface NativeScheduleCronInput {
  readonly expression: string
  readonly time_zone: string
}

export interface NativeScheduleLocalAtInput {
  readonly date: string
  readonly time: string
  readonly time_zone: string
}

export type NativeScheduleAtInput = string | NativeScheduleLocalAtInput

export type NativeScheduleTiming =
  | { readonly kind: 'after'; readonly after_seconds: number }
  | { readonly kind: 'at'; readonly at: NativeScheduleAtInput }
  | { readonly kind: 'every'; readonly every_seconds: number }
  | { readonly kind: 'daily'; readonly daily: NativeScheduleDailyInput }
  | { readonly kind: 'weekly'; readonly weekly: NativeScheduleWeeklyInput }
  | { readonly kind: 'cron'; readonly cron: NativeScheduleCronInput }
  | { readonly kind: 'rrule'; readonly rrule: string }

export interface NativeScheduleSessionCreateSpec {
  readonly workspaceId?: string
  readonly cwd?: string
  readonly agentPreset?: string
}

export type NativeScheduleTargetRequest =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'new_once'; readonly create?: NativeScheduleSessionCreateSpec }
  | { readonly kind: 'new'; readonly create?: NativeScheduleSessionCreateSpec }

export type NativeScheduleTarget =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'new_once'; readonly sessionId: string; readonly create: NativeScheduleSessionCreateSpec }
  | { readonly kind: 'new'; readonly create: NativeScheduleSessionCreateSpec }

export interface NativeScheduleDeliveryReceipt {
  readonly scheduledAt: string
  readonly deliveredAt: string
  readonly messageId: string
  readonly targetSessionId: string
}

export interface NativeScheduleDeliveryRecord extends NativeScheduleDeliveryReceipt {
  readonly prompt?: string
}

export interface NativeScheduleDeliveryRetentionBounds {
  readonly days: number
  readonly records: number
}

type NativeScheduleRecordBase = {
  readonly id: string
  readonly title: string
  readonly prompt: string
  readonly scheduledAt: string
}

export type NativeScheduleRecord =
  | (NativeScheduleRecordBase & { readonly kind: 'after'; readonly afterSeconds: number })
  | (NativeScheduleRecordBase & { readonly kind: 'at' })
  | (NativeScheduleRecordBase & { readonly kind: 'every'; readonly everySeconds: number })
  | (NativeScheduleRecordBase & { readonly kind: 'daily'; readonly time: string; readonly timeZone: string })
  | (NativeScheduleRecordBase & {
    readonly kind: 'weekly'
    readonly time: string
    readonly timeZone: string
    readonly weekdays: readonly number[]
  })
  | (NativeScheduleRecordBase & { readonly kind: 'cron'; readonly expression: string; readonly timeZone: string })
  | (NativeScheduleRecordBase & { readonly kind: 'rrule'; readonly rrule: string })

export type NativeScheduleCatalogEntry = NativeScheduleRecord & {
  readonly target: NativeScheduleTarget
  readonly involvedSessionIds: readonly string[]
  readonly status: 'active' | 'paused' | 'ended'
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly executionActive?: true
  readonly deliveryFloorEndsAt?: string
  readonly lastDelivery?: NativeScheduleDeliveryReceipt
}

export interface NativeScheduleListInput extends NativeReadOptions {
  readonly active?: boolean
  readonly limit?: number
  readonly offset?: number
}

export interface NativeScheduleListResult {
  readonly items: readonly NativeScheduleCatalogEntry[]
  readonly shown: number
  readonly total: number
  readonly limit: number
  readonly offset: number
}

export interface NativeScheduleHistoryInput extends NativeReadOptions {
  readonly limit: number
  readonly before?: string
}

export interface NativeScheduleHistoryPage {
  readonly id: string
  readonly records: readonly NativeScheduleDeliveryRecord[]
  readonly earlierRecordsUnavailable: boolean
  readonly earlierRecordsPruned: boolean
  readonly retention: NativeScheduleDeliveryRetentionBounds
  readonly nextBefore?: string
}

export interface NativeScheduleCreateInput extends NativeReadOptions {
  readonly title: string
  readonly prompt: string
  readonly timing: NativeScheduleTiming
  readonly target?: NativeScheduleTargetRequest
}

export interface NativeSchedulePatch {
  readonly title?: string
  readonly prompt?: string
  readonly timing?: NativeScheduleTiming
  readonly target?: NativeScheduleTargetRequest
  readonly active?: boolean
}

export interface NativeScheduleEditInput extends NativeReadOptions {
  readonly patch: NativeSchedulePatch
  readonly expectedUpdatedAt?: string | null
}

export type NativeScheduleCreateResult =
  | NativeMutationResult<NativeScheduleCatalogEntry>
  | NativeNotDispatchedFailure

export type NativeScheduleEditResult =
  | NativeMutationResult<NativeScheduleCatalogEntry>
  | NativeNotDispatchedFailure

export type NativeScheduleRunResult =
  | NativeAdmissionResult<NativeScheduleCatalogEntry>
  | NativeNotDispatchedFailure

type ScheduleListRequest = {
  readonly active?: boolean
  readonly limit?: number
  readonly offset?: number
}

type ScheduleViewRequest = { readonly id: string }

type ScheduleHistoryRequest = {
  readonly id: string
  readonly limit: number
  readonly before?: string
}

type ScheduleCreateRequest = {
  readonly title: string
  readonly prompt: string
  readonly timing: NativeScheduleTiming
  readonly target?: NativeScheduleTargetRequest
}

type ScheduleEditRequest = {
  readonly id: string
  readonly action: 'update'
  readonly patch: NativeSchedulePatch
  readonly expectedUpdatedAt?: string | null
}

type ScheduleRunRequest = { readonly id: string }

/** The structural slice of the mounted official generated `schedule` namespace. */
export interface NativeScheduleRemoteNamespace {
  readonly deliveryLimits?: () => Promise<RemoteResult<unknown>>
  readonly catalog?: () => Promise<RemoteResult<unknown>>
  readonly list?: (request: ScheduleListRequest) => Promise<RemoteResult<unknown>>
  readonly view?: (request: ScheduleViewRequest) => Promise<RemoteResult<unknown>>
  readonly history?: (request: ScheduleHistoryRequest) => Promise<RemoteResult<unknown>>
  readonly create?: (request: ScheduleCreateRequest, signal?: AbortSignal) => Promise<RemoteResult<unknown>>
  readonly edit?: (request: ScheduleEditRequest, signal?: AbortSignal) => Promise<RemoteResult<unknown>>
  readonly run?: (request: ScheduleRunRequest, signal?: AbortSignal) => Promise<RemoteResult<unknown>>
}

/** The root admission capture, matching the shared Native Client read primitive. */
export interface NativeScheduleReadAdmission {
  readonly generation: object | undefined
  readonly signal: AbortSignal
  readonly callerAborted: () => boolean
  release(): void
}

/** One already-awaited official unary result or its classified transport failure. */
export type NativeScheduleReadOutcome<T> = RemoteResult<T> | NativeReadFailure

/** The existing root-read primitives plus the live root facts bound by the caller. */
export interface NativeScheduleDeps {
  admitRootRead(signal?: AbortSignal): NativeScheduleReadAdmission | NativeReadFailure | NativeNotDispatchedFailure
  awaitRootRead<T>(
    admission: NativeScheduleReadAdmission,
    call: () => Promise<RemoteResult<T>>,
  ): Promise<NativeScheduleReadOutcome<T>>
  rootReadCandidate<T, U>(
    outcome: NativeScheduleReadOutcome<T>,
    map: (value: T) => U,
  ): NativeReadResult<U>
  finalizeRootRead<T>(
    admission: NativeScheduleReadAdmission,
    candidate: NativeReadResult<T>,
  ): NativeReadResult<T>
  readonly closed: boolean
  readonly lifetime: { readonly signal: AbortSignal }
  readonly generation: { getSnapshot(): object | undefined }
  readonly schedule: NativeScheduleRemoteNamespace | undefined
}

type ScheduleRefusalCode =
  | 'schedule_not_found'
  | 'delivery_cursor_not_found'
  | 'schedule_conflict'
  | 'schedule_execution_pending'

const SCHEDULE_REFUSAL_MESSAGES: Readonly<Record<ScheduleRefusalCode, string>> = {
  schedule_not_found: 'The schedule was not found.',
  delivery_cursor_not_found: 'The schedule delivery history cursor was not found.',
  schedule_conflict: 'The schedule was changed after it was read.',
  schedule_execution_pending: 'The schedule already has a pending execution.',
}

const GATEWAY_SCHEDULE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'gateway/method-unavailable',
  'gateway/invocation-unavailable',
])

function invalidInput(message: string): Error {
  return Object.assign(new Error(`native-client: ${message}`), { code: 'NATIVE_CLIENT_INVALID_INPUT' })
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidInput(`${label} is required`)
  return value
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireObjectArg(value: unknown, label: string): Record<string, unknown> {
  if (!isRecordValue(value)) throw invalidInput(`${label} is required`)
  return value
}

function closedResult(): NativeClosedFailure {
  return { kind: 'closed', code: 'NATIVE_CLIENT_CLOSED', message: 'The Native Client is closed.' }
}

function scheduleNotDispatchedResult(): NativeNotDispatchedFailure {
  return {
    kind: 'not-dispatched',
    code: 'NATIVE_SCHEDULE_NOT_DISPATCHED',
    message: 'The Schedule operation was cancelled before dispatch.',
  }
}

function disconnectedResult(): NativeUnavailableFailure {
  return {
    kind: 'unavailable',
    code: 'NATIVE_DISCONNECTED',
    message: 'No authenticated Host generation is current.',
  }
}

function unsupportedResult(message: string): NativeUnsupportedFailure {
  return { kind: 'unsupported', code: 'NATIVE_SCHEDULE_UNSUPPORTED', message }
}

function unknownAfterDispatch(): NativeUnknownFailure {
  return {
    kind: 'unknown',
    code: 'NATIVE_OPERATION_CANCELLED_AFTER_DISPATCH',
    message: 'The official call was cancelled after it entered the dispatch path.',
  }
}

function invalidResponseResult(): NativeUnavailableFailure {
  return {
    kind: 'unavailable',
    code: 'NATIVE_INVALID_RESPONSE',
    message: 'The official service returned an unusable response.',
  }
}

function invalidWriteResponseResult(): NativeUnknownFailure {
  return {
    kind: 'unknown',
    code: 'NATIVE_INVALID_RESPONSE',
    message: 'The official service returned an unusable response.',
  }
}

function copyScheduleValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyScheduleValue)
  if (!isRecordValue(value)) return value
  const copy: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) copy[key] = copyScheduleValue(entry)
  return copy
}

function stringValue(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw new TypeError(`${label}: invalid ${key}`)
  return value
}

function optionalStringValue(record: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError(`${label}: invalid ${key}`)
  return value
}

function booleanValue(record: Record<string, unknown>, key: string, label: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') throw new TypeError(`${label}: invalid ${key}`)
  return value
}

function numberValue(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${label}: invalid ${key}`)
  return value
}

function integerValue(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError(`${label}: invalid ${key}`)
  return value
}

function stringArrayValue(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new TypeError(`${label}: expected an array`)
  return value.map(item => {
    if (typeof item !== 'string') throw new TypeError(`${label}: invalid entry`)
    return item
  })
}

function weekdayArrayValue(value: unknown, label: string): number[] {
  if (!Array.isArray(value)) throw new TypeError(`${label}: invalid weekdays`)
  return value.map(day => {
    if (typeof day !== 'number' || !Number.isInteger(day)) throw new TypeError(`${label}: invalid weekdays`)
    return day
  })
}

function scheduleSessionCreateSpecOf(value: unknown): NativeScheduleSessionCreateSpec {
  const record = recordOf(value, 'schedule target create')
  const workspaceId = optionalStringValue(record, 'workspaceId', 'schedule target create')
  const cwd = optionalStringValue(record, 'cwd', 'schedule target create')
  const agentPreset = optionalStringValue(record, 'agentPreset', 'schedule target create')
  return {
    ...workspaceId === undefined ? {} : { workspaceId },
    ...cwd === undefined ? {} : { cwd },
    ...agentPreset === undefined ? {} : { agentPreset },
  }
}

function scheduleTargetOf(value: unknown): NativeScheduleTarget {
  const record = recordOf(value, 'schedule target')
  if (record.kind === 'session') {
    return { kind: 'session', sessionId: stringValue(record, 'sessionId', 'schedule target') }
  }
  if (record.kind === 'new_once') {
    return {
      kind: 'new_once',
      sessionId: stringValue(record, 'sessionId', 'schedule target'),
      create: scheduleSessionCreateSpecOf(record.create),
    }
  }
  if (record.kind === 'new') {
    return { kind: 'new', create: scheduleSessionCreateSpecOf(record.create) }
  }
  throw new TypeError('schedule target: invalid kind')
}

function scheduleDeliveryReceiptOf(value: unknown): NativeScheduleDeliveryReceipt {
  const record = recordOf(value, 'schedule delivery receipt')
  return {
    scheduledAt: stringValue(record, 'scheduledAt', 'schedule delivery receipt'),
    deliveredAt: stringValue(record, 'deliveredAt', 'schedule delivery receipt'),
    messageId: stringValue(record, 'messageId', 'schedule delivery receipt'),
    targetSessionId: stringValue(record, 'targetSessionId', 'schedule delivery receipt'),
  }
}

function scheduleDeliveryRecordOf(value: unknown): NativeScheduleDeliveryRecord {
  const record = recordOf(value, 'schedule delivery record')
  const receipt = scheduleDeliveryReceiptOf(record)
  const prompt = optionalStringValue(record, 'prompt', 'schedule delivery record')
  return prompt === undefined ? receipt : { ...receipt, prompt }
}

function scheduleRetentionBoundsOf(value: unknown): NativeScheduleDeliveryRetentionBounds {
  const record = recordOf(value, 'schedule delivery retention')
  return {
    days: numberValue(record, 'days', 'schedule delivery retention'),
    records: numberValue(record, 'records', 'schedule delivery retention'),
  }
}

/** Validate and detach one official `deliveryLimits` result. */
export function scheduleDeliveryLimitsOf(value: unknown): NativeScheduleDeliveryLimits {
  const record = recordOf(value, 'schedule delivery limits')
  return { newSessionIntervalSeconds: numberValue(record, 'newSessionIntervalSeconds', 'schedule delivery limits') }
}

/**
 * Validate and detach one official Schedule catalog entry. Every nested
 * object/array is copied; Host order and optional-field absence are preserved.
 */
export function scheduleCatalogEntryOf(value: unknown): NativeScheduleCatalogEntry {
  const entry = recordOf(value, 'schedule entry')
  const base = {
    id: stringValue(entry, 'id', 'schedule entry'),
    title: stringValue(entry, 'title', 'schedule entry'),
    prompt: stringValue(entry, 'prompt', 'schedule entry'),
    scheduledAt: stringValue(entry, 'scheduledAt', 'schedule entry'),
  }
  let record: NativeScheduleRecord
  switch (entry.kind) {
    case 'after':
      record = { ...base, kind: 'after', afterSeconds: numberValue(entry, 'afterSeconds', 'schedule entry') }
      break
    case 'at':
      record = { ...base, kind: 'at' }
      break
    case 'every':
      record = { ...base, kind: 'every', everySeconds: numberValue(entry, 'everySeconds', 'schedule entry') }
      break
    case 'daily':
      record = {
        ...base,
        kind: 'daily',
        time: stringValue(entry, 'time', 'schedule entry'),
        timeZone: stringValue(entry, 'timeZone', 'schedule entry'),
      }
      break
    case 'weekly':
      record = {
        ...base,
        kind: 'weekly',
        time: stringValue(entry, 'time', 'schedule entry'),
        timeZone: stringValue(entry, 'timeZone', 'schedule entry'),
        weekdays: weekdayArrayValue(entry.weekdays, 'schedule entry'),
      }
      break
    case 'cron':
      record = {
        ...base,
        kind: 'cron',
        expression: stringValue(entry, 'expression', 'schedule entry'),
        timeZone: stringValue(entry, 'timeZone', 'schedule entry'),
      }
      break
    case 'rrule':
      record = { ...base, kind: 'rrule', rrule: stringValue(entry, 'rrule', 'schedule entry') }
      break
    default:
      throw new TypeError('schedule entry: invalid kind')
  }
  const status = entry.status
  if (status !== 'active' && status !== 'paused' && status !== 'ended') {
    throw new TypeError('schedule entry: invalid status')
  }
  const createdAt = optionalStringValue(entry, 'createdAt', 'schedule entry')
  const updatedAt = optionalStringValue(entry, 'updatedAt', 'schedule entry')
  const deliveryFloorEndsAt = optionalStringValue(entry, 'deliveryFloorEndsAt', 'schedule entry')
  let executionActive: true | undefined
  if (entry.executionActive !== undefined) {
    if (entry.executionActive !== true) throw new TypeError('schedule entry: invalid executionActive')
    executionActive = true
  }
  const lastDelivery = entry.lastDelivery === undefined
    ? undefined
    : scheduleDeliveryReceiptOf(entry.lastDelivery)
  return {
    ...record,
    target: scheduleTargetOf(entry.target),
    involvedSessionIds: stringArrayValue(entry.involvedSessionIds, 'schedule entry involvedSessionIds'),
    status,
    ...createdAt === undefined ? {} : { createdAt },
    ...updatedAt === undefined ? {} : { updatedAt },
    ...executionActive === undefined ? {} : { executionActive },
    ...deliveryFloorEndsAt === undefined ? {} : { deliveryFloorEndsAt },
    ...lastDelivery === undefined ? {} : { lastDelivery },
  }
}

/** Validate and detach one official catalog array, preserving Host order. */
export function scheduleCatalogEntriesOf(value: unknown): readonly NativeScheduleCatalogEntry[] {
  if (!Array.isArray(value)) throw new TypeError('schedule catalog: expected an array')
  return value.map(scheduleCatalogEntryOf)
}

/** Validate and detach one official `list` page. */
export function scheduleListResultOf(value: unknown): NativeScheduleListResult {
  const record = recordOf(value, 'schedule list result')
  const items = record.items
  if (!Array.isArray(items)) throw new TypeError('schedule list result: invalid items')
  return {
    items: items.map(scheduleCatalogEntryOf),
    shown: integerValue(record, 'shown', 'schedule list result'),
    total: integerValue(record, 'total', 'schedule list result'),
    limit: integerValue(record, 'limit', 'schedule list result'),
    offset: integerValue(record, 'offset', 'schedule list result'),
  }
}

/** Validate and detach one official delivery-history page. */
export function scheduleHistoryPageOf(value: unknown): NativeScheduleHistoryPage {
  const record = recordOf(value, 'schedule delivery history')
  const records = record.records
  if (!Array.isArray(records)) throw new TypeError('schedule delivery history: invalid records')
  const nextBefore = optionalStringValue(record, 'nextBefore', 'schedule delivery history')
  return {
    id: stringValue(record, 'id', 'schedule delivery history'),
    records: records.map(scheduleDeliveryRecordOf),
    earlierRecordsUnavailable: booleanValue(record, 'earlierRecordsUnavailable', 'schedule delivery history'),
    earlierRecordsPruned: booleanValue(record, 'earlierRecordsPruned', 'schedule delivery history'),
    retention: scheduleRetentionBoundsOf(record.retention),
    ...nextBefore === undefined ? {} : { nextBefore },
  }
}

function scheduleValueRefusalOf(
  record: Record<string, unknown>,
  allowed: readonly ScheduleRefusalCode[],
): NativeRejectedFailure | undefined {
  if (record.code === undefined) return undefined
  const code = record.code
  if (typeof code !== 'string' || typeof record.id !== 'string' || !allowed.includes(code as ScheduleRefusalCode)) {
    throw new TypeError('schedule response: invalid refusal result')
  }
  return { kind: 'rejected', code, message: SCHEDULE_REFUSAL_MESSAGES[code as ScheduleRefusalCode] }
}

function scheduleViewValueOf(value: unknown): NativeReadResult<NativeScheduleCatalogEntry> {
  const record = recordOf(value, 'schedule view')
  const refusal = scheduleValueRefusalOf(record, ['schedule_not_found'])
  if (refusal !== undefined) return refusal
  return { kind: 'ok', value: scheduleCatalogEntryOf(record) }
}

function scheduleHistoryValueOf(value: unknown): NativeReadResult<NativeScheduleHistoryPage> {
  const record = recordOf(value, 'schedule history')
  const refusal = scheduleValueRefusalOf(record, ['schedule_not_found', 'delivery_cursor_not_found'])
  if (refusal !== undefined) return refusal
  return { kind: 'ok', value: scheduleHistoryPageOf(record) }
}

function gatewayScheduleUnavailable(
  outcome: NativeScheduleReadOutcome<unknown>,
): NativeUnsupportedFailure | undefined {
  if ('kind' in outcome) {
    return GATEWAY_SCHEDULE_UNAVAILABLE_CODES.has(outcome.code)
      ? { kind: 'unsupported', code: outcome.code, message: outcome.message }
      : undefined
  }
  if (outcome.ok) return undefined
  const code = remoteFailureCode(outcome.error)
  if (code === undefined || !GATEWAY_SCHEDULE_UNAVAILABLE_CODES.has(code)) return undefined
  return { kind: 'unsupported', code, message: remoteFailureMessage(outcome.error) }
}

type ScheduleReadMethod = 'deliveryLimits' | 'catalog' | 'list' | 'view' | 'history'

async function readScheduleWithDeps<U>(
  deps: NativeScheduleDeps,
  signal: AbortSignal | undefined,
  method: ScheduleReadMethod,
  call: (schedule: NativeScheduleRemoteNamespace) => Promise<RemoteResult<unknown>>,
  convert: (value: unknown) => NativeReadResult<U>,
): Promise<NativeCancellableReadResult<U>> {
  const admission = deps.admitRootRead(signal)
  if ('kind' in admission) return admission
  try {
    const schedule = deps.schedule
    if (schedule === undefined) {
      return deps.finalizeRootRead(admission, unsupportedResult('The Host schedule namespace is not available.'))
    }
    if (typeof schedule[method] !== 'function') {
      return deps.finalizeRootRead(
        admission,
        unsupportedResult(`The Host schedule namespace does not expose ${method}.`),
      )
    }
    const outcome = await deps.awaitRootRead(
      admission,
      () => abortable(call(schedule), admission.signal),
    )
    const unavailable = gatewayScheduleUnavailable(outcome)
    if (unavailable !== undefined) return deps.finalizeRootRead(admission, unavailable)
    const candidate = deps.rootReadCandidate(outcome, convert)
    if (candidate.kind !== 'ok') return deps.finalizeRootRead(admission, candidate)
    return deps.finalizeRootRead(admission, candidate.value)
  } finally {
    admission.release()
  }
}

function readValue<T>(convert: (value: unknown) => T): (value: unknown) => NativeReadResult<T> {
  return value => ({ kind: 'ok', value: convert(value) })
}

export async function readRootScheduleDeliveryLimits(
  deps: NativeScheduleDeps,
  options?: NativeReadOptions,
): Promise<NativeCancellableReadResult<NativeScheduleDeliveryLimits>> {
  return await readScheduleWithDeps(
    deps,
    options?.signal,
    'deliveryLimits',
    schedule => schedule.deliveryLimits!(),
    readValue(scheduleDeliveryLimitsOf),
  )
}

export async function readRootScheduleCatalog(
  deps: NativeScheduleDeps,
  options?: NativeReadOptions,
): Promise<NativeCancellableReadResult<readonly NativeScheduleCatalogEntry[]>> {
  return await readScheduleWithDeps(
    deps,
    options?.signal,
    'catalog',
    schedule => schedule.catalog!(),
    readValue(scheduleCatalogEntriesOf),
  )
}

function captureScheduleListInput(input: NativeScheduleListInput | undefined): {
  readonly request: ScheduleListRequest
  readonly signal: AbortSignal | undefined
} {
  if (input === undefined) return { request: {}, signal: undefined }
  const record = requireObjectArg(input, 'listSchedules input')
  const active = record.active
  if (active !== undefined && typeof active !== 'boolean') throw invalidInput('active must be a boolean')
  const limit = record.limit
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) {
    throw invalidInput('limit must be a positive safe integer')
  }
  const offset = record.offset
  if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)) {
    throw invalidInput('offset must be a non-negative safe integer')
  }
  return {
    request: {
      ...active === undefined ? {} : { active },
      ...limit === undefined ? {} : { limit },
      ...offset === undefined ? {} : { offset },
    },
    signal: (input as NativeScheduleListInput).signal,
  }
}

export async function readRootScheduleList(
  deps: NativeScheduleDeps,
  input?: NativeScheduleListInput,
): Promise<NativeCancellableReadResult<NativeScheduleListResult>> {
  const captured = captureScheduleListInput(input)
  return await readScheduleWithDeps(
    deps,
    captured.signal,
    'list',
    schedule => schedule.list!(captured.request),
    readValue(scheduleListResultOf),
  )
}

export async function readRootSchedule(
  deps: NativeScheduleDeps,
  scheduleId: string,
  options?: NativeReadOptions,
): Promise<NativeCancellableReadResult<NativeScheduleCatalogEntry>> {
  const id = requireNonEmptyString(scheduleId, 'scheduleId')
  return await readScheduleWithDeps(
    deps,
    options?.signal,
    'view',
    schedule => schedule.view!({ id }),
    scheduleViewValueOf,
  )
}

function captureScheduleHistoryInput(input: NativeScheduleHistoryInput): {
  readonly limit: number
  readonly before: string | undefined
  readonly signal: AbortSignal | undefined
} {
  const record = requireObjectArg(input, 'readScheduleHistory input')
  const limit = record.limit
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw invalidInput('limit must be a safe integer from 1 through 100')
  }
  const before = record.before
  if (before !== undefined && (typeof before !== 'string' || before.trim() === '')) {
    throw invalidInput('before must be a non-empty string')
  }
  return { limit, before, signal: (input as NativeScheduleHistoryInput).signal }
}

export async function readRootScheduleHistory(
  deps: NativeScheduleDeps,
  scheduleId: string,
  input: NativeScheduleHistoryInput,
): Promise<NativeCancellableReadResult<NativeScheduleHistoryPage>> {
  const id = requireNonEmptyString(scheduleId, 'scheduleId')
  const captured = captureScheduleHistoryInput(input)
  const request: ScheduleHistoryRequest = {
    id,
    limit: captured.limit,
    ...captured.before === undefined ? {} : { before: captured.before },
  }
  return await readScheduleWithDeps(
    deps,
    captured.signal,
    'history',
    schedule => schedule.history!(request),
    scheduleHistoryValueOf,
  )
}

function captureScheduleCreateInput(input: NativeScheduleCreateInput): {
  readonly request: ScheduleCreateRequest
  readonly signal: AbortSignal | undefined
} {
  const record = requireObjectArg(input, 'createSchedule input')
  if (typeof record.title !== 'string') throw invalidInput('title must be a string')
  if (typeof record.prompt !== 'string') throw invalidInput('prompt must be a string')
  if (!isRecordValue(record.timing)) throw invalidInput('timing must be an object')
  if (record.target !== undefined && !isRecordValue(record.target)) throw invalidInput('target must be an object')
  return {
    request: {
      title: record.title,
      prompt: record.prompt,
      timing: copyScheduleValue(record.timing) as NativeScheduleTiming,
      ...record.target === undefined
        ? {}
        : { target: copyScheduleValue(record.target) as NativeScheduleTargetRequest },
    },
    signal: (input as NativeScheduleCreateInput).signal,
  }
}

function captureScheduleEditInput(scheduleId: string, input: NativeScheduleEditInput): {
  readonly request: ScheduleEditRequest
  readonly signal: AbortSignal | undefined
} {
  const record = requireObjectArg(input, 'editSchedule input')
  if (!isRecordValue(record.patch)) throw invalidInput('patch must be an object')
  if (!Object.values(record.patch).some(value => value !== undefined)) {
    throw invalidInput('patch must include at least one field')
  }
  const expectedUpdatedAt = record.expectedUpdatedAt
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null
    && typeof expectedUpdatedAt !== 'string') {
    throw invalidInput('expectedUpdatedAt must be a string or null')
  }
  return {
    request: {
      id: scheduleId,
      action: 'update',
      patch: copyScheduleValue(record.patch) as NativeSchedulePatch,
      ...expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt },
    },
    signal: (input as NativeScheduleEditInput).signal,
  }
}

function scheduleWriteFailure(error: unknown): NativeMutationFailure {
  const code = remoteFailureCode(error)
  const message = remoteFailureMessage(error)
  if (code === 'gateway/method-unavailable' || code === 'gateway/invocation-unavailable') {
    return { kind: 'unsupported', code, message }
  }
  if (code !== undefined && (
    code === 'schedule/input-invalid'
    || code === 'schedule/target-archived'
    || code === 'gateway/bad-request'
    || GATEWAY_PRE_INVOCATION_CODES.has(code)
  )) {
    return { kind: 'rejected', code, message }
  }
  return { kind: 'unknown', code: code ?? 'NATIVE_SCHEDULE_UNKNOWN', message }
}

type ScheduleWriteAttempt =
  | { readonly kind: 'success'; readonly value: NativeScheduleCatalogEntry }
  | NativeMutationFailure
  | NativeNotDispatchedFailure

async function attemptScheduleWrite(
  deps: NativeScheduleDeps,
  signal: AbortSignal | undefined,
  method: 'create' | 'edit' | 'run',
  refusalCodes: readonly ScheduleRefusalCode[],
  call: (schedule: NativeScheduleRemoteNamespace, waitSignal: AbortSignal) => Promise<RemoteResult<unknown>>,
): Promise<ScheduleWriteAttempt> {
  if (deps.closed) return closedResult()
  if (signal?.aborted === true) return scheduleNotDispatchedResult()
  if (deps.generation.getSnapshot() === undefined) return disconnectedResult()
  const schedule = deps.schedule
  if (schedule === undefined) return unsupportedResult('The Host schedule namespace is not available.')
  if (typeof schedule[method] !== 'function') {
    return unsupportedResult(`The Host schedule namespace does not expose ${method}.`)
  }
  const waitSignal = signal === undefined
    ? deps.lifetime.signal
    : AbortSignal.any([deps.lifetime.signal, signal])
  let result: RemoteResult<unknown>
  try {
    result = await abortable(call(schedule, waitSignal), waitSignal)
  } catch (error) {
    if (waitSignal.aborted || isRemoteCancellation(error)) return unknownAfterDispatch()
    const code = remoteFailureCode(error)
    return {
      kind: 'unknown',
      code: code ?? 'NATIVE_SCHEDULE_UNKNOWN',
      message: remoteFailureMessage(error),
    }
  }
  if (!result.ok) return scheduleWriteFailure(result.error)
  try {
    const record = recordOf(result.value, 'schedule result')
    const refusal = scheduleValueRefusalOf(record, refusalCodes)
    if (refusal !== undefined) return refusal
    return { kind: 'success', value: scheduleCatalogEntryOf(record) }
  } catch {
    return invalidWriteResponseResult()
  }
}

export async function createRootSchedule(
  deps: NativeScheduleDeps,
  input: NativeScheduleCreateInput,
): Promise<NativeScheduleCreateResult> {
  const captured = captureScheduleCreateInput(input)
  const attempt = await attemptScheduleWrite(
    deps,
    captured.signal,
    'create',
    [],
    (schedule, waitSignal) => schedule.create!(captured.request, waitSignal),
  )
  return attempt.kind === 'success' ? { kind: 'committed', value: attempt.value } : attempt
}

export async function editRootSchedule(
  deps: NativeScheduleDeps,
  scheduleId: string,
  input: NativeScheduleEditInput,
): Promise<NativeScheduleEditResult> {
  const id = requireNonEmptyString(scheduleId, 'scheduleId')
  const captured = captureScheduleEditInput(id, input)
  const attempt = await attemptScheduleWrite(
    deps,
    captured.signal,
    'edit',
    ['schedule_not_found', 'schedule_conflict'],
    (schedule, waitSignal) => schedule.edit!(captured.request, waitSignal),
  )
  return attempt.kind === 'success' ? { kind: 'committed', value: attempt.value } : attempt
}

export async function runRootSchedule(
  deps: NativeScheduleDeps,
  scheduleId: string,
  options?: NativeReadOptions,
): Promise<NativeScheduleRunResult> {
  const id = requireNonEmptyString(scheduleId, 'scheduleId')
  const attempt = await attemptScheduleWrite(
    deps,
    options?.signal,
    'run',
    ['schedule_not_found', 'schedule_execution_pending'],
    (schedule, waitSignal) => schedule.run!({ id }, waitSignal),
  )
  return attempt.kind === 'success' ? { kind: 'accepted', value: attempt.value } : attempt
}
