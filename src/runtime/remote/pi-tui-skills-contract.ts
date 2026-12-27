/**
 * The private Host Skills invalidation contract, shared by the ONE Host and
 * Client contribution.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-skills-contract
 */

import type {
  InvocationDescriptor,
  RemoteStreamHandle,
  TypertCodec,
} from '@deepseek-ai/dsh-typert-protocol'

export const PI_TUI_SKILLS_NAMESPACE = 'piTuiSkills'
export const PI_TUI_SKILLS_WATCH_INVALIDATIONS_ENDPOINT = '@xmoon76/dsh-pi-tui#piTuiSkills/watchInvalidations'

export interface PiTuiSkillsInvalidationFrame {
  readonly kind: 'invalidated'
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label}: the value must be an object`)
  }
  return value as Record<string, unknown>
}

function assertOnlyKeys(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new TypeError(`${label}: unexpected field ${JSON.stringify(key)}`)
  }
}

export function parsePiTuiSkillsInvalidationFrame(value: unknown): PiTuiSkillsInvalidationFrame {
  const record = recordOf(value, 'piTuiSkills/watchInvalidations frame')
  assertOnlyKeys(record, ['kind'], 'piTuiSkills/watchInvalidations frame')
  if (record.kind !== 'invalidated') {
    throw new TypeError('piTuiSkills/watchInvalidations frame: kind must be invalidated')
  }
  return { kind: 'invalidated' }
}

const INVALIDATION_FRAME_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: `${PI_TUI_SKILLS_WATCH_INVALIDATIONS_ENDPOINT}:frame`,
  create: () => ({ parse: parsePiTuiSkillsInvalidationFrame }),
  decode: parsePiTuiSkillsInvalidationFrame,
}

export const PI_TUI_SKILLS_WATCH_INVALIDATIONS: InvocationDescriptor = {
  id: PI_TUI_SKILLS_WATCH_INVALIDATIONS_ENDPOINT,
  service: PI_TUI_SKILLS_NAMESPACE,
  namespace: PI_TUI_SKILLS_NAMESPACE,
  method: 'watchInvalidations',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [],
  cancellation: { parameter: 'signal' },
  result: INVALIDATION_FRAME_CODEC,
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    'piTuiSkills/watchInvalidations': (
      signal?: AbortSignal,
    ) => RemoteStreamHandle<PiTuiSkillsInvalidationFrame, never>
  }

  interface TypertRemoteNamespaceMap {
    'piTuiSkills': {
      watchInvalidations: (
        signal?: AbortSignal,
      ) => RemoteStreamHandle<PiTuiSkillsInvalidationFrame, never>
    }
  }
}
