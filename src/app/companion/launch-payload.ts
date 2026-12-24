/**
 * Frozen `--companion-v1` launch payload codec (Overall v2.0 §4.3.1 / T1).
 *
 * The payload travels through an external terminal multiplexer / terminal
 * host's argv, so the wire form is unpadded base64url(UTF-8 compact JSON)
 * with a hard 16 KiB decoded ceiling and a strict closed-field schema. Every
 * caller fails closed on malformed, oversized, relative-path or unknown-field
 * input.
 *
 * @module @xmoon76/dsh-pi-tui/app/companion/launch-payload
 */

import { isAbsolute } from 'node:path'
import type { CompanionSlotClass, CompanionTargetSpec } from './open-router.ts'

export const COMPANION_LAUNCH_FLAG = '--companion-v1' as const
export const COMPANION_PAYLOAD_VERSION = 1 as const
export const MAX_COMPANION_PAYLOAD_BYTES = 16 * 1024

/** The maximum unpadded base64url length of a 16 KiB JSON payload. */
const MAX_COMPANION_PAYLOAD_ENCODED_LENGTH = Math.ceil((MAX_COMPANION_PAYLOAD_BYTES * 4) / 3)
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u

export interface CompanionLaunchTargetJobOpening {
  readonly kind: string
  readonly label: string
  readonly status: string
}

export type CompanionLaunchTarget =
  | { readonly kind: 'terminal'; readonly sessionId: string; readonly terminalId: string }
  | {
      readonly kind: 'job'
      readonly sessionId: string
      readonly jobId: string
      readonly opening?: CompanionLaunchTargetJobOpening
      readonly theme?: 'dark' | 'light'
    }
  | {
      readonly kind: 'subagent'
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly mode: 'one-shot' | 'continuable'
      readonly depth: number
      readonly label?: string
      readonly activity?: 'running' | 'inactive'
      readonly theme?: 'dark' | 'light'
    }
  | {
      readonly kind: 'side'
      readonly parentSessionId: string
      readonly sideSessionId: string
      readonly title?: string
      readonly theme?: 'dark' | 'light'
    }
  | {
      readonly kind: 'plugin-panel'
      readonly channelId: string
      readonly panelId: string
      readonly title: string
      readonly slotClass: CompanionSlotClass
      readonly theme?: 'dark' | 'light'
    }

export interface CompanionLaunchPayloadV1 {
  readonly v: 1
  readonly dshAnchor: string
  readonly dshHome: string
  readonly profile: string
  readonly hostInstanceId: string
  readonly target: CompanionLaunchTarget
}

export interface CompanionLaunchContext {
  readonly dshAnchor: string
  readonly dshHome: string
  readonly profile: string
  readonly hostInstanceId: string
  readonly nodeExecPath: string
  readonly nodeExecArgv: readonly string[]
  readonly clientEntryPath: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireStringField(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) {
    throw new Error(`companion launch payload: ${label} must be a non-empty string without NUL`)
  }
  return value
}

function requireAbsolutePathField(value: unknown, label: string): string {
  const text = requireStringField(value, label)
  if (!isAbsolute(text)) {
    throw new Error(`companion launch payload: ${label} must be an absolute path`)
  }
  return text
}

function assertExactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[], label: string): void {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`companion launch payload: ${label} contains unknown field ${JSON.stringify(key)}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new Error(`companion launch payload: ${label} is missing field ${JSON.stringify(key)}`)
  }
}

function validateTarget(value: unknown): CompanionLaunchTarget {
  if (!isRecord(value)) throw new Error('companion launch payload: target must be an object')
  if (value.kind === 'terminal') {
    assertExactKeys(value, ['kind', 'sessionId', 'terminalId'], [], 'target')
    return {
      kind: 'terminal',
      sessionId: requireStringField(value.sessionId, 'target.sessionId'),
      terminalId: requireStringField(value.terminalId, 'target.terminalId'),
    }
  }
  if (value.kind === 'job') {
    assertExactKeys(value, ['kind', 'sessionId', 'jobId'], ['opening', 'theme'], 'target')
    const sessionId = requireStringField(value.sessionId, 'target.sessionId')
    const jobId = requireStringField(value.jobId, 'target.jobId')
    let opening: CompanionLaunchTargetJobOpening | undefined
    if (Object.hasOwn(value, 'opening')) {
      if (!isRecord(value.opening)) throw new Error('companion launch payload: target.opening must be an object')
      assertExactKeys(value.opening, ['kind', 'label', 'status'], [], 'target.opening')
      opening = {
        kind: requireStringField(value.opening.kind, 'target.opening.kind'),
        label: requireStringField(value.opening.label, 'target.opening.label'),
        status: requireStringField(value.opening.status, 'target.opening.status'),
      }
    }
    let theme: 'dark' | 'light' | undefined
    if (Object.hasOwn(value, 'theme')) {
      if (value.theme !== 'dark' && value.theme !== 'light') {
        throw new Error('companion launch payload: target.theme must be "dark" or "light"')
      }
      theme = value.theme
    }
    return {
      kind: 'job',
      sessionId,
      jobId,
      ...(opening === undefined ? {} : { opening }),
      ...(theme === undefined ? {} : { theme }),
    }
  }
  if (value.kind === 'subagent') {
    assertExactKeys(value, ['kind', 'parentSessionId', 'childSessionId', 'mode', 'depth'], ['label', 'activity', 'theme'], 'target')
    const parentSessionId = requireStringField(value.parentSessionId, 'target.parentSessionId')
    const childSessionId = requireStringField(value.childSessionId, 'target.childSessionId')
    if (value.mode !== 'one-shot' && value.mode !== 'continuable') {
      throw new Error('companion launch payload: target.mode must be "one-shot" or "continuable"')
    }
    if (typeof value.depth !== 'number' || !Number.isInteger(value.depth) || value.depth < 1) {
      throw new Error('companion launch payload: target.depth must be a positive integer')
    }
    let label: string | undefined
    if (Object.hasOwn(value, 'label')) {
      label = requireStringField(value.label, 'target.label')
    }
    let activity: 'running' | 'inactive' | undefined
    if (Object.hasOwn(value, 'activity')) {
      if (value.activity !== 'running' && value.activity !== 'inactive') {
        throw new Error('companion launch payload: target.activity must be "running" or "inactive"')
      }
      activity = value.activity
    }
    let theme: 'dark' | 'light' | undefined
    if (Object.hasOwn(value, 'theme')) {
      if (value.theme !== 'dark' && value.theme !== 'light') {
        throw new Error('companion launch payload: target.theme must be "dark" or "light"')
      }
      theme = value.theme
    }
    return {
      kind: 'subagent',
      parentSessionId,
      childSessionId,
      mode: value.mode,
      depth: value.depth,
      ...(label === undefined ? {} : { label }),
      ...(activity === undefined ? {} : { activity }),
      ...(theme === undefined ? {} : { theme }),
    }
  }
  if (value.kind === 'side') {
    assertExactKeys(value, ['kind', 'parentSessionId', 'sideSessionId'], ['title', 'theme'], 'target')
    const parentSessionId = requireStringField(value.parentSessionId, 'target.parentSessionId')
    const sideSessionId = requireStringField(value.sideSessionId, 'target.sideSessionId')
    let title: string | undefined
    if (Object.hasOwn(value, 'title')) {
      title = requireStringField(value.title, 'target.title')
    }
    let theme: 'dark' | 'light' | undefined
    if (Object.hasOwn(value, 'theme')) {
      if (value.theme !== 'dark' && value.theme !== 'light') {
        throw new Error('companion launch payload: target.theme must be "dark" or "light"')
      }
      theme = value.theme
    }
    return {
      kind: 'side',
      parentSessionId,
      sideSessionId,
      ...(title === undefined ? {} : { title }),
      ...(theme === undefined ? {} : { theme }),
    }
  }
  if (value.kind === 'plugin-panel') {
    assertExactKeys(value, ['kind', 'channelId', 'panelId', 'title', 'slotClass'], ['theme'], 'target')
    const channelId = requireStringField(value.channelId, 'target.channelId')
    if (!/^[0-9a-f]{32}$/u.test(channelId)) {
      throw new Error('companion launch payload: target.channelId must be 32 lowercase hex characters')
    }
    const panelId = requireStringField(value.panelId, 'target.panelId')
    const title = requireStringField(value.title, 'target.title')
    if (value.slotClass !== 'readonly-inspector' && value.slotClass !== 'interactive') {
      throw new Error('companion launch payload: target.slotClass must be "readonly-inspector" or "interactive"')
    }
    let theme: 'dark' | 'light' | undefined
    if (Object.hasOwn(value, 'theme')) {
      if (value.theme !== 'dark' && value.theme !== 'light') {
        throw new Error('companion launch payload: target.theme must be "dark" or "light"')
      }
      theme = value.theme
    }
    return {
      kind: 'plugin-panel',
      channelId,
      panelId,
      title,
      slotClass: value.slotClass,
      ...(theme === undefined ? {} : { theme }),
    }
  }
  throw new Error(`companion launch payload: unsupported target kind ${JSON.stringify(value.kind)}`)
}

function validatePayload(value: unknown): CompanionLaunchPayloadV1 {
  if (!isRecord(value)) throw new Error('companion launch payload: root must be an object')
  assertExactKeys(value, ['v', 'dshAnchor', 'dshHome', 'profile', 'hostInstanceId', 'target'], [], 'payload')
  if (value.v !== COMPANION_PAYLOAD_VERSION) {
    throw new Error(`companion launch payload: v must be ${String(COMPANION_PAYLOAD_VERSION)}`)
  }
  return {
    v: COMPANION_PAYLOAD_VERSION,
    dshAnchor: requireAbsolutePathField(value.dshAnchor, 'dshAnchor'),
    dshHome: requireAbsolutePathField(value.dshHome, 'dshHome'),
    profile: requireStringField(value.profile, 'profile'),
    hostInstanceId: requireStringField(value.hostInstanceId, 'hostInstanceId'),
    target: validateTarget(value.target),
  }
}

/** Encode and validate one payload as unpadded base64url(UTF-8 compact JSON). */
export function encodeCompanionLaunchPayload(payload: CompanionLaunchPayloadV1): string {
  const validated = validatePayload(payload)
  const json = JSON.stringify(validated)
  if (Buffer.byteLength(json, 'utf8') > MAX_COMPANION_PAYLOAD_BYTES) {
    throw new Error(`companion launch payload exceeds ${String(MAX_COMPANION_PAYLOAD_BYTES)} bytes`)
  }
  return Buffer.from(json, 'utf8').toString('base64url')
}

/** Decode and strictly validate one `--companion-v1` payload value. */
export function decodeCompanionLaunchPayload(encoded: string): CompanionLaunchPayloadV1 {
  if (encoded === '' || encoded.length > MAX_COMPANION_PAYLOAD_ENCODED_LENGTH || !BASE64URL_PATTERN.test(encoded)) {
    throw new Error('companion launch payload: invalid unpadded base64url value')
  }
  const buffer = Buffer.from(encoded, 'base64url')
  if (buffer.toString('base64url') !== encoded) {
    throw new Error('companion launch payload: non-canonical unpadded base64url value')
  }
  if (buffer.byteLength > MAX_COMPANION_PAYLOAD_BYTES) {
    throw new Error(`companion launch payload exceeds ${String(MAX_COMPANION_PAYLOAD_BYTES)} bytes`)
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new Error('companion launch payload: value is not valid UTF-8')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new Error('companion launch payload: value is not valid JSON')
  }
  return validatePayload(parsed)
}

/**
 * Find the `--companion-v1 <value>` or `--companion-v1=<value>` argument.
 * Returns `undefined` when the flag is absent; a missing value or a repeated
 * flag fails closed.
 */
export function parseCompanionLaunchArgv(argv: readonly string[]): string | undefined {
  let flagIndex = -1
  let flagTokenLength = 0
  let encoded: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    let value: string | undefined
    if (arg === COMPANION_LAUNCH_FLAG) {
      value = argv[index + 1]
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new Error('companion launch argv: --companion-v1 requires a payload value')
      }
      flagIndex = index
      flagTokenLength = 2
      index += 1
    } else if (arg.startsWith(`${COMPANION_LAUNCH_FLAG}=`)) {
      value = arg.slice(COMPANION_LAUNCH_FLAG.length + 1)
      if (value === '') throw new Error('companion launch argv: --companion-v1 requires a payload value')
      flagIndex = index
      flagTokenLength = 1
    } else {
      continue
    }
    if (encoded !== undefined) throw new Error('companion launch argv: --companion-v1 may appear only once')
    encoded = value
  }
  if (flagIndex === -1) return undefined
  // A full Node process argv carries only the executable and entry-script
  // tokens before the flag; every other positional argument is rejected.
  if (flagIndex > 2 || flagIndex + flagTokenLength !== argv.length) {
    throw new Error('companion launch argv: unexpected positional arguments')
  }
  return encoded
}

/** Strip inherited launcher/terminal identity and pin the payload's DSH_HOME. */
export function scrubCompanionEnvironment(env: NodeJS.ProcessEnv, dshHome: string): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith('SPLIT_PROCESS_') || key.startsWith('DSH_PI_TUI_') || key.startsWith('OSC7577_')) {
      delete env[key]
    }
  }
  env.DSH_HOME = dshHome
}

/**
 * Strip inherited inspector/profiler options from the parent's Node execArgv.
 * Two-token value forms (for example `--inspect-port 9229` or
 * `--cpu-prof-dir /dir`) must drop their following value as well or Node
 * would treat that value as the companion script path.
 */
export function filterCompanionNodeExecArgv(execArgv: readonly string[]): string[] {
  const kept: string[] = []
  for (let index = 0; index < execArgv.length; index += 1) {
    const argument = execArgv[index]!
    if (!/^--(?:inspect|cpu-prof|heap-prof)/u.test(argument)) {
      kept.push(argument)
      continue
    }
    if (!argument.includes('=') && index + 1 < execArgv.length && !execArgv[index + 1]!.startsWith('-')) {
      index += 1
    }
  }
  return kept
}

/**
 * Build the companion Client argv for a splittable target. Unsupported targets
 * and payloads beyond the frozen ceiling return `undefined` so the controller takes
 * its fullscreen fallback.
 */
export function buildCompanionClientArgv(
  launch: CompanionLaunchContext,
  spec: CompanionTargetSpec,
): readonly string[] | undefined {
  const target = spec.payload
  if (target === undefined) return undefined
  if (
    target.kind !== 'terminal'
    && target.kind !== 'job'
    && target.kind !== 'subagent'
    && target.kind !== 'side'
    && target.kind !== 'plugin-panel'
  ) return undefined
  try {
    const launchTarget: CompanionLaunchTarget = target.kind === 'terminal'
      ? { kind: 'terminal', sessionId: target.sessionId, terminalId: target.terminalId }
      : target.kind === 'side' ? {
          kind: 'side',
          parentSessionId: target.parentSessionId,
          sideSessionId: target.sideSessionId,
          ...(target.title === undefined || target.title === '' ? {} : { title: target.title }),
          ...(target.theme === undefined ? {} : { theme: target.theme }),
        }
      : target.kind === 'plugin-panel' ? {
          kind: 'plugin-panel',
          channelId: target.channelId,
          panelId: target.panelId,
          title: target.title,
          slotClass: target.slotClass,
          ...(target.theme === undefined ? {} : { theme: target.theme }),
        }
      : target.kind === 'job' ? {
          kind: 'job',
          sessionId: target.sessionId,
          jobId: target.jobId,
          ...(target.opening === undefined ? {} : {
            opening: {
              kind: target.opening.kind,
              label: target.opening.label,
              status: target.opening.status,
            },
          }),
          ...(target.theme === undefined ? {} : { theme: target.theme }),
        }
      : {
          kind: 'subagent',
          parentSessionId: target.parentSessionId,
          childSessionId: target.childSessionId,
          mode: target.mode === 'continuable' ? 'continuable' : 'one-shot',
          depth: Number.isInteger(target.depth) && (target.depth as number) >= 1 ? target.depth as number : 1,
          ...(target.label === undefined || target.label === '' ? {} : { label: target.label }),
          ...(target.activity === undefined ? {} : { activity: target.activity }),
          ...(target.theme === undefined ? {} : { theme: target.theme }),
        }
    const encoded = encodeCompanionLaunchPayload({
      v: COMPANION_PAYLOAD_VERSION,
      dshAnchor: launch.dshAnchor,
      dshHome: launch.dshHome,
      profile: launch.profile,
      hostInstanceId: launch.hostInstanceId,
      target: launchTarget,
    })
    if (launch.nodeExecPath === '' || launch.clientEntryPath === '') return undefined
    return [
      launch.nodeExecPath,
      ...launch.nodeExecArgv,
      launch.clientEntryPath,
      COMPANION_LAUNCH_FLAG,
      encoded,
    ]
  } catch {
    return undefined
  }
}
