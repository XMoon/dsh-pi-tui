/** Detached typed projections of the FR5-B official Host-owned Settings
 * sections (Agent loop, Shell execution, Session log upload). The adapters own
 * the descriptor access; every projection reports `undefined` for a value it
 * cannot prove instead of inventing a schema default. */
import type {
  ActionCardsConfig,
  AgentLoopSettings,
  AgentTeamDefault,
  AuxiliaryDefaultModelChoice,
  AuxiliaryDefaultPreference,
  AuxiliaryModelRoute,
  AuxiliaryTaskModelChoice,
  AuxiliaryTaskPreferenceValue,
  HostShellExecutor,
  SessionLogUpload,
  ShellExecutionSettings,
} from './config-port.ts'

/** The typed effective/inherited facts of ONE current Settings descriptor. */
export interface SectionFacts<T extends object> {
  readonly effective: T
  readonly inherited: T
  /** Effective-to-inherited difference; not USER patch key presence. */
  readonly overridden: Readonly<Record<keyof T, boolean>>
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
    ? value as Record<string, unknown>
    : undefined
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function positiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function projectAgentLoopSettings(
  effectiveValue: unknown,
  inheritedValue: unknown,
): SectionFacts<AgentLoopSettings> | undefined {
  const effectiveRecord = plainRecord(effectiveValue)
  const inheritedRecord = plainRecord(inheritedValue)
  if (effectiveRecord === undefined || inheritedRecord === undefined) return undefined
  const effectiveBudget = effectiveRecord.maxParallelToolCalls
  const inheritedBudget = inheritedRecord.maxParallelToolCalls
  if (!positiveSafeInteger(effectiveBudget) || !positiveSafeInteger(inheritedBudget)) return undefined
  return Object.freeze({
    effective: Object.freeze({ maxParallelToolCalls: effectiveBudget }),
    inherited: Object.freeze({ maxParallelToolCalls: inheritedBudget }),
    overridden: Object.freeze({ maxParallelToolCalls: effectiveBudget !== inheritedBudget }),
  })
}

export function projectShellExecutionSettings(
  executor: HostShellExecutor,
): (effectiveValue: unknown, inheritedValue: unknown) => SectionFacts<ShellExecutionSettings> | undefined {
  return (effectiveValue, inheritedValue) => {
    const effectiveRecord = plainRecord(effectiveValue)
    const inheritedRecord = plainRecord(inheritedValue)
    if (effectiveRecord === undefined || inheritedRecord === undefined) return undefined
    const timeoutMs = effectiveRecord.timeoutMs
    const maxOutputBytes = effectiveRecord.maxOutputBytes
    const inheritedTimeoutMs = inheritedRecord.timeoutMs
    const inheritedMaxOutputBytes = inheritedRecord.maxOutputBytes
    if (!positiveFinite(timeoutMs) || !positiveFinite(maxOutputBytes)
      || !positiveFinite(inheritedTimeoutMs) || !positiveFinite(inheritedMaxOutputBytes)) return undefined
    return Object.freeze({
      effective: Object.freeze({ executor, timeoutMs, maxOutputBytes }),
      inherited: Object.freeze({ executor, timeoutMs: inheritedTimeoutMs, maxOutputBytes: inheritedMaxOutputBytes }),
      overridden: Object.freeze({
        // The executor is a Host observation, never an override comparison.
        executor: false,
        timeoutMs: timeoutMs !== inheritedTimeoutMs,
        maxOutputBytes: maxOutputBytes !== inheritedMaxOutputBytes,
      }),
    })
  }
}

function projectEnabledSwitch(
  effectiveValue: unknown,
  inheritedValue: unknown,
): SectionFacts<{ readonly enabled: boolean }> | undefined {
  const effectiveRecord = plainRecord(effectiveValue)
  const inheritedRecord = plainRecord(inheritedValue)
  if (effectiveRecord === undefined || inheritedRecord === undefined) return undefined
  if (typeof effectiveRecord.enabled !== 'boolean' || typeof inheritedRecord.enabled !== 'boolean') return undefined
  return Object.freeze({
    effective: Object.freeze({ enabled: effectiveRecord.enabled }),
    inherited: Object.freeze({ enabled: inheritedRecord.enabled }),
    overridden: Object.freeze({ enabled: effectiveRecord.enabled !== inheritedRecord.enabled }),
  })
}

export function projectSessionLogUpload(
  effectiveValue: unknown,
  inheritedValue: unknown,
): SectionFacts<SessionLogUpload> | undefined {
  return projectEnabledSwitch(effectiveValue, inheritedValue)
}

export function projectActionCards(
  effectiveValue: unknown,
  inheritedValue: unknown,
): SectionFacts<ActionCardsConfig> | undefined {
  return projectEnabledSwitch(effectiveValue, inheritedValue)
}

export function projectAgentTeamDefault(
  effectiveValue: unknown,
  inheritedValue: unknown,
): SectionFacts<AgentTeamDefault> | undefined {
  const effectiveRecord = plainRecord(effectiveValue)
  const inheritedRecord = plainRecord(inheritedValue)
  if (effectiveRecord === undefined || inheritedRecord === undefined) return undefined
  if (typeof effectiveRecord.defaultEnabled !== 'boolean' || typeof inheritedRecord.defaultEnabled !== 'boolean') return undefined
  return Object.freeze({
    effective: Object.freeze({ defaultEnabled: effectiveRecord.defaultEnabled }),
    inherited: Object.freeze({ defaultEnabled: inheritedRecord.defaultEnabled }),
    overridden: Object.freeze({ defaultEnabled: effectiveRecord.defaultEnabled !== inheritedRecord.defaultEnabled }),
  })
}

function auxiliaryRouteOf(value: unknown): AuxiliaryModelRoute | undefined {
  const record = plainRecord(value)
  if (record === undefined) return undefined
  if (typeof record.provider !== 'string' || record.provider === '') return undefined
  if (typeof record.model !== 'string' || record.model === '') return undefined
  return Object.freeze({ provider: record.provider, model: record.model })
}

function auxiliaryEffortFact(value: unknown): { readonly ok: boolean; readonly value?: string } {
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string' || value === '') return { ok: false }
  return { ok: true, value }
}

function sameAuxiliaryChoice(
  left: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined,
  right: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined,
): boolean {
  if (typeof left === 'string' || left === undefined) return left === right
  if (typeof right === 'string' || right === undefined) return false
  return left.provider === right.provider && left.model === right.model
}

/** The official `auxiliary-model` shared default. */
export function projectAuxiliaryDefault(
  effectiveValue: unknown,
  inheritedValue: unknown,
): SectionFacts<AuxiliaryDefaultPreference> | undefined {
  const effectiveRecord = plainRecord(effectiveValue)
  const inheritedRecord = plainRecord(inheritedValue)
  if (effectiveRecord === undefined || inheritedRecord === undefined) return undefined
  const effectiveModel = effectiveRecord.model === 'automatic'
    ? 'automatic' as const
    : auxiliaryRouteOf(effectiveRecord.model)
  const inheritedModel = inheritedRecord.model === 'automatic'
    ? 'automatic' as const
    : auxiliaryRouteOf(inheritedRecord.model)
  if (effectiveModel === undefined || inheritedModel === undefined) return undefined
  const effectiveEffort = auxiliaryEffortFact(effectiveRecord.reasoningEffort)
  const inheritedEffort = auxiliaryEffortFact(inheritedRecord.reasoningEffort)
  if (!effectiveEffort.ok || !inheritedEffort.ok) return undefined
  return Object.freeze({
    effective: Object.freeze({
      model: effectiveModel,
      ...effectiveEffort.value === undefined ? {} : { reasoningEffort: effectiveEffort.value },
    }),
    inherited: Object.freeze({
      model: inheritedModel,
      ...inheritedEffort.value === undefined ? {} : { reasoningEffort: inheritedEffort.value },
    }),
    overridden: Object.freeze({
      model: !sameAuxiliaryChoice(effectiveModel, inheritedModel),
      reasoningEffort: effectiveEffort.value !== inheritedEffort.value,
    }),
  })
}

function auxiliaryTaskChoiceOf(value: unknown): AuxiliaryTaskModelChoice | undefined | null {
  if (value === undefined) return undefined
  if (value === 'auxiliary' || value === 'primary') return value
  return auxiliaryRouteOf(value) ?? null
}

/** The official `auxiliary-model-<taskId>` task override row. */
export function projectAuxiliaryTask(
  effectiveValue: unknown,
  inheritedValue: unknown,
): SectionFacts<AuxiliaryTaskPreferenceValue> | undefined {
  const effectiveRecord = plainRecord(effectiveValue)
  const inheritedRecord = plainRecord(inheritedValue)
  if (effectiveRecord === undefined || inheritedRecord === undefined) return undefined
  const effectiveModel = auxiliaryTaskChoiceOf(effectiveRecord.model)
  const inheritedModel = auxiliaryTaskChoiceOf(inheritedRecord.model)
  if (effectiveModel === null || inheritedModel === null) return undefined
  const effectiveEffort = auxiliaryEffortFact(effectiveRecord.reasoningEffort)
  const inheritedEffort = auxiliaryEffortFact(inheritedRecord.reasoningEffort)
  if (!effectiveEffort.ok || !inheritedEffort.ok) return undefined
  return Object.freeze({
    effective: Object.freeze({
      ...effectiveModel === undefined ? {} : { model: effectiveModel },
      ...effectiveEffort.value === undefined ? {} : { reasoningEffort: effectiveEffort.value },
    }),
    inherited: Object.freeze({
      ...inheritedModel === undefined ? {} : { model: inheritedModel },
      ...inheritedEffort.value === undefined ? {} : { reasoningEffort: inheritedEffort.value },
    }),
    overridden: Object.freeze({
      model: !sameAuxiliaryChoice(effectiveModel, inheritedModel),
      reasoningEffort: effectiveEffort.value !== inheritedEffort.value,
    }),
  })
}
