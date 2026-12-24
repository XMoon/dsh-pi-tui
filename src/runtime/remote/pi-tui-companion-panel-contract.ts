/**
 * The private `piTuiCompanionPanel` Remote contract: an Owner-only,
 * non-persistent frame relay between the main Client and a companion panel
 * renderer process. The main Client remains the sole plugin execution
 * authority; the companion process renders sanitized ExtensionView frames and
 * returns normalized input events.
 *
 * ```text
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionPanel/openChannel
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionPanel/publishFrame
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionPanel/closeChannel
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionPanel/attachCompanion
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionPanel/sendInput
 * endpoint   @xmoon76/dsh-pi-tui#piTuiCompanionPanel/watchEvents
 * service    piTuiCompanionPanel   (Host Cordis service key)
 * namespace  piTuiCompanionPanel   (wire namespace)
 * ```
 *
 * Stream items are validated explicitly by both ends: the Gateway's
 * `ClientStreamHandle.iterate()` yields downlink items RAW without applying
 * the descriptor's result codec.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-companion-panel-contract
 */

import type {
  InvocationDescriptor,
  RemoteResult,
  RemoteStreamHandle,
  TypertCodec,
  TypertRemoteContribution,
} from '@deepseek-ai/dsh-typert-protocol'
import type { ExtensionView, NormalizedKey } from '../../extension/public-types.ts'
import { validateExtensionView } from '../../domain/extension-view/validator.ts'

/** The npm package that owns the private Remote methods. */
export const PI_TUI_COMPANION_PANEL_PACKAGE = '@xmoon76/dsh-pi-tui'

/** The wire namespace (and Host Cordis service key) of the private service. */
export const PI_TUI_COMPANION_PANEL_NAMESPACE = 'piTuiCompanionPanel'

export const PI_TUI_COMPANION_PANEL_MAX_CHANNELS_PER_PEER = 16
export const PI_TUI_COMPANION_PANEL_HOST_ATTACH_TTL_MS = 15_000
export const PI_TUI_COMPANION_PANEL_HOST_ORPHAN_CLEANUP_MS = 5_000
export const PI_TUI_COMPANION_PANEL_CLIENT_ATTACH_TTL_MS = 10_000
export const PI_TUI_COMPANION_PANEL_OPEN_TIMEOUT_MS = 3_000
export const PI_TUI_COMPANION_PANEL_CLOSE_TIMEOUT_MS = 2_000
export const PI_TUI_COMPANION_PANEL_FRAME_BATCH_MS = 16
export const PI_TUI_COMPANION_PANEL_MAX_FRAME_BYTES = 128 * 1024
export const PI_TUI_COMPANION_PANEL_MAX_INPUT_TEXT_BYTES = 16 * 1024
export const PI_TUI_COMPANION_PANEL_WATCH_QUEUE_LIMIT = 64
export const PI_TUI_COMPANION_PANEL_CONNECT_TIMEOUT_MS = 5_000
export const PI_TUI_COMPANION_PANEL_DISCONNECT_NOTICE_MS = 1_500

/** Stable endpoint identifiers. */
export const PI_TUI_COMPANION_PANEL_OPEN_CHANNEL_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionPanel/openChannel'
export const PI_TUI_COMPANION_PANEL_PUBLISH_FRAME_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionPanel/publishFrame'
export const PI_TUI_COMPANION_PANEL_CLOSE_CHANNEL_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionPanel/closeChannel'
export const PI_TUI_COMPANION_PANEL_ATTACH_COMPANION_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionPanel/attachCompanion'
export const PI_TUI_COMPANION_PANEL_SEND_INPUT_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionPanel/sendInput'
export const PI_TUI_COMPANION_PANEL_WATCH_EVENTS_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiCompanionPanel/watchEvents'

export type CompanionPanelCloseReason =
  | 'closed-by-plugin'
  | 'create-failed'
  | 'plugin-unloaded'
  | 'split-rollback'
  | 'attach-timeout'
  | 'owner-disconnected'
  | 'companion-closed'

export type CompanionPanelSlotClass = 'readonly-inspector' | 'interactive'
export type CompanionPanelThemeTone = 'dark' | 'light'

export interface CompanionPanelOpenSpec {
  readonly panelId: string
  readonly title: string
  readonly slotClass: CompanionPanelSlotClass
  readonly themeTone: CompanionPanelThemeTone
}

export interface CompanionPanelViewport {
  readonly width: number
  readonly height: number
}

export type CompanionPanelOpenResult =
  | { readonly ok: true; readonly channelId: string }
  | { readonly ok: false; readonly code: 'channel-limit-exceeded' | 'unauthorized' }

export type CompanionPanelPublishResult =
  | { readonly ok: true; readonly accepted: boolean }
  | { readonly ok: false; readonly code: 'channel-not-found' | 'not-owner' }

export type CompanionPanelSendInputResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'channel-not-found' | 'not-attached-companion' }

export type CompanionPanelWireInputEvent =
  | { readonly kind: 'key'; readonly key: NormalizedKey }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'paste'; readonly text: string }
  | { readonly kind: 'resize'; readonly width: number; readonly height: number }

export type CompanionPanelDownlinkEvent =
  | {
      readonly kind: 'frame'
      readonly seq: number
      readonly frame: ExtensionView
      readonly title?: string
      readonly themeTone?: CompanionPanelThemeTone
    }
  | { readonly kind: 'closed'; readonly reason: CompanionPanelCloseReason }
  | { readonly kind: 'rejected'; readonly code: 'channel-not-found' | 'channel-already-attached' }

export type CompanionPanelUplinkEvent =
  | { readonly kind: 'attached'; readonly width: number; readonly height: number }
  | { readonly kind: 'input'; readonly event: CompanionPanelWireInputEvent }
  | { readonly kind: 'detached' }
  | { readonly kind: 'closed'; readonly reason: CompanionPanelCloseReason }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'companion-panel/not-owner': { readonly channelId: string }
    'companion-panel/already-watching': { readonly channelId: string }
  }

  interface TypertRemoteMap {
    'piTuiCompanionPanel/openChannel': (
      spec: CompanionPanelOpenSpec,
      signal?: AbortSignal,
    ) => Promise<RemoteResult<CompanionPanelOpenResult>>
    'piTuiCompanionPanel/publishFrame': (
      channelId: string,
      seq: number,
      frame: ExtensionView,
      title: string | undefined,
      themeTone: CompanionPanelThemeTone | undefined,
      signal?: AbortSignal,
    ) => Promise<RemoteResult<CompanionPanelPublishResult>>
    'piTuiCompanionPanel/closeChannel': (
      channelId: string,
      reason: CompanionPanelCloseReason,
      signal?: AbortSignal,
    ) => Promise<RemoteResult<{ readonly ok: true }>>
    'piTuiCompanionPanel/attachCompanion': (
      channelId: string,
      initialViewport: CompanionPanelViewport,
      signal?: AbortSignal,
    ) => RemoteStreamHandle<CompanionPanelDownlinkEvent, never>
    'piTuiCompanionPanel/sendInput': (
      channelId: string,
      event: CompanionPanelWireInputEvent,
      signal?: AbortSignal,
    ) => Promise<RemoteResult<CompanionPanelSendInputResult>>
    'piTuiCompanionPanel/watchEvents': (
      channelId: string,
      signal?: AbortSignal,
    ) => RemoteStreamHandle<CompanionPanelUplinkEvent, never>
  }

  interface TypertRemoteNamespaceMap {
    'piTuiCompanionPanel': {
      openChannel(
        spec: CompanionPanelOpenSpec,
        signal?: AbortSignal,
      ): Promise<RemoteResult<CompanionPanelOpenResult>>
      publishFrame(
        channelId: string,
        seq: number,
        frame: ExtensionView,
        title: string | undefined,
        themeTone: CompanionPanelThemeTone | undefined,
        signal?: AbortSignal,
      ): Promise<RemoteResult<CompanionPanelPublishResult>>
      closeChannel(
        channelId: string,
        reason: CompanionPanelCloseReason,
        signal?: AbortSignal,
      ): Promise<RemoteResult<{ readonly ok: true }>>
      attachCompanion(
        channelId: string,
        initialViewport: CompanionPanelViewport,
        signal?: AbortSignal,
      ): RemoteStreamHandle<CompanionPanelDownlinkEvent, never>
      sendInput(
        channelId: string,
        event: CompanionPanelWireInputEvent,
        signal?: AbortSignal,
      ): Promise<RemoteResult<CompanionPanelSendInputResult>>
      watchEvents(
        channelId: string,
        signal?: AbortSignal,
      ): RemoteStreamHandle<CompanionPanelUplinkEvent, never>
    }
  }
}

const CHANNEL_ID_PATTERN = /^[0-9a-f]{32}$/u
const MAX_PANEL_ID_BYTES = 2048
const MAX_TITLE_CHARS = 256
const MAX_KEY_CHARS = 64
const MAX_VIEWPORT_DIMENSION = 4096

const CLOSE_REASONS: readonly CompanionPanelCloseReason[] = [
  'closed-by-plugin',
  'create-failed',
  'plugin-unloaded',
  'split-rollback',
  'attach-timeout',
  'owner-disconnected',
  'companion-closed',
]
const SLOT_CLASSES: readonly CompanionPanelSlotClass[] = ['readonly-inspector', 'interactive']
const THEME_TONES: readonly CompanionPanelThemeTone[] = ['dark', 'light']
const OPEN_FAILURE_CODES = ['channel-limit-exceeded', 'unauthorized'] as const
const PUBLISH_FAILURE_CODES = ['channel-not-found', 'not-owner'] as const
const SEND_FAILURE_CODES = ['channel-not-found', 'not-attached-companion'] as const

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
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) throw new TypeError(`${label}: missing field ${JSON.stringify(key)}`)
  }
}

function exactKeysWithOptional(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new TypeError(`${label}: unexpected field ${JSON.stringify(key)}`)
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw new TypeError(`${label}: missing field ${JSON.stringify(key)}`)
  }
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new TypeError(`${label}: expected a string`)
  return value
}

function requireNonEmptyString(value: unknown, label: string): string {
  const text = requireString(value, label)
  if (text.length === 0) throw new TypeError(`${label}: expected a non-empty string`)
  return text
}

function charLength(text: string): number {
  return Array.from(text).length
}

function parseChannelId(value: unknown): string {
  if (!isValidCompanionChannelId(value)) {
    throw new TypeError('piTuiCompanionPanel channelId: expected 32 lowercase hex characters')
  }
  return value
}

function parsePanelId(value: unknown): string {
  const text = requireNonEmptyString(value, 'piTuiCompanionPanel panelId')
  if (Buffer.byteLength(text, 'utf8') > MAX_PANEL_ID_BYTES) {
    throw new TypeError(`piTuiCompanionPanel panelId: exceeds ${MAX_PANEL_ID_BYTES} UTF-8 bytes`)
  }
  return text
}

function parseTitle(value: unknown): string {
  const text = requireNonEmptyString(value, 'piTuiCompanionPanel title')
  if (charLength(text) > MAX_TITLE_CHARS) {
    throw new TypeError(`piTuiCompanionPanel title: exceeds ${MAX_TITLE_CHARS} characters`)
  }
  return text
}

function parseOptionalTitle(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return parseTitle(value)
}

function parseSlotClass(value: unknown): CompanionPanelSlotClass {
  if (typeof value !== 'string' || !(SLOT_CLASSES as readonly string[]).includes(value)) {
    throw new TypeError('piTuiCompanionPanel slotClass: expected "readonly-inspector" or "interactive"')
  }
  return value as CompanionPanelSlotClass
}

function parseThemeTone(value: unknown): CompanionPanelThemeTone {
  if (typeof value !== 'string' || !(THEME_TONES as readonly string[]).includes(value)) {
    throw new TypeError('piTuiCompanionPanel themeTone: expected "dark" or "light"')
  }
  return value as CompanionPanelThemeTone
}

function parseOptionalThemeTone(value: unknown): CompanionPanelThemeTone | undefined {
  if (value === undefined) return undefined
  return parseThemeTone(value)
}

function parseCloseReason(value: unknown): CompanionPanelCloseReason {
  if (typeof value !== 'string' || !(CLOSE_REASONS as readonly string[]).includes(value)) {
    throw new TypeError('piTuiCompanionPanel closeReason: unknown reason')
  }
  return value as CompanionPanelCloseReason
}

function parseSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('piTuiCompanionPanel seq: expected a positive safe integer')
  }
  return value
}

function parseViewportDimensions(record: Record<string, unknown>, label: string): CompanionPanelViewport {
  const width = record.width
  const height = record.height
  if (
    typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > MAX_VIEWPORT_DIMENSION
    || typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1 || height > MAX_VIEWPORT_DIMENSION
  ) {
    throw new TypeError(`${label}: width and height must be integers in 1..${MAX_VIEWPORT_DIMENSION}`)
  }
  return { width, height }
}

function parseOpenSpec(value: unknown): CompanionPanelOpenSpec {
  const label = 'piTuiCompanionPanel openChannel spec'
  const record = recordOf(value, label)
  exactKeys(record, ['panelId', 'title', 'slotClass', 'themeTone'], label)
  return {
    panelId: parsePanelId(record.panelId),
    title: parseTitle(record.title),
    slotClass: parseSlotClass(record.slotClass),
    themeTone: parseThemeTone(record.themeTone),
  }
}

/** Whether a value is one 32-hex-character CSPRNG channel id. */
export function isValidCompanionChannelId(value: unknown): value is string {
  return typeof value === 'string' && CHANNEL_ID_PATTERN.test(value)
}

/** Whether a value is one strict positive viewport. */
export function isValidViewport(value: unknown): value is CompanionPanelViewport {
  try {
    const record = recordOf(value, 'piTuiCompanionPanel viewport')
    exactKeys(record, ['width', 'height'], 'piTuiCompanionPanel viewport')
    parseViewportDimensions(record, 'piTuiCompanionPanel viewport')
    return true
  } catch {
    return false
  }
}

function parseViewport(value: unknown): CompanionPanelViewport {
  const label = 'piTuiCompanionPanel viewport'
  const record = recordOf(value, label)
  exactKeys(record, ['width', 'height'], label)
  return parseViewportDimensions(record, label)
}

function parseNormalizedKey(value: unknown): NormalizedKey {
  const label = 'piTuiCompanionPanel key'
  const record = recordOf(value, label)
  exactKeys(record, ['key', 'ctrl', 'alt', 'shift', 'super'], label)
  const key = requireNonEmptyString(record.key, `${label}.key`)
  if (charLength(key) > MAX_KEY_CHARS) {
    throw new TypeError(`${label}.key: exceeds ${MAX_KEY_CHARS} characters`)
  }
  for (const modifier of ['ctrl', 'alt', 'shift', 'super'] as const) {
    if (typeof record[modifier] !== 'boolean') {
      throw new TypeError(`${label}.${modifier}: expected a boolean`)
    }
  }
  return {
    key,
    ctrl: record.ctrl as boolean,
    alt: record.alt as boolean,
    shift: record.shift as boolean,
    super: record.super as boolean,
  }
}

function parseWireInputText(value: unknown, label: string): string {
  const text = requireString(value, `${label} text`)
  if (Buffer.byteLength(text, 'utf8') > PI_TUI_COMPANION_PANEL_MAX_INPUT_TEXT_BYTES) {
    throw new TypeError(`${label}: exceeds ${PI_TUI_COMPANION_PANEL_MAX_INPUT_TEXT_BYTES} UTF-8 bytes`)
  }
  return text
}

/** Validate and detach one wire input event. */
export function validateWireInputEvent(value: unknown): CompanionPanelWireInputEvent {
  const label = 'piTuiCompanionPanel input event'
  const record = recordOf(value, label)
  if (record.kind === 'key') {
    exactKeys(record, ['kind', 'key'], label)
    return { kind: 'key', key: parseNormalizedKey(record.key) }
  }
  if (record.kind === 'text') {
    exactKeys(record, ['kind', 'text'], label)
    return { kind: 'text', text: parseWireInputText(record.text, `${label} (text)`) }
  }
  if (record.kind === 'paste') {
    exactKeys(record, ['kind', 'text'], label)
    return { kind: 'paste', text: parseWireInputText(record.text, `${label} (paste)`) }
  }
  if (record.kind === 'resize') {
    exactKeys(record, ['kind', 'width', 'height'], label)
    const viewport = parseViewportDimensions(record, label)
    return { kind: 'resize', width: viewport.width, height: viewport.height }
  }
  throw new TypeError(`${label}: unknown kind ${JSON.stringify(record.kind)}`)
}

function parseOpenResult(value: unknown): CompanionPanelOpenResult {
  const label = 'piTuiCompanionPanel openChannel result'
  const record = recordOf(value, label)
  if (record.ok === true) {
    exactKeys(record, ['ok', 'channelId'], label)
    return { ok: true, channelId: parseChannelId(record.channelId) }
  }
  if (record.ok === false) {
    exactKeys(record, ['ok', 'code'], label)
    if (typeof record.code !== 'string' || !(OPEN_FAILURE_CODES as readonly string[]).includes(record.code)) {
      throw new TypeError(`${label}: unknown code ${JSON.stringify(record.code)}`)
    }
    return { ok: false, code: record.code as (typeof OPEN_FAILURE_CODES)[number] }
  }
  throw new TypeError(`${label}: ok must be a boolean`)
}

function parsePublishResult(value: unknown): CompanionPanelPublishResult {
  const label = 'piTuiCompanionPanel publishFrame result'
  const record = recordOf(value, label)
  if (record.ok === true) {
    exactKeys(record, ['ok', 'accepted'], label)
    if (typeof record.accepted !== 'boolean') throw new TypeError(`${label}: accepted must be a boolean`)
    return { ok: true, accepted: record.accepted }
  }
  if (record.ok === false) {
    exactKeys(record, ['ok', 'code'], label)
    if (typeof record.code !== 'string' || !(PUBLISH_FAILURE_CODES as readonly string[]).includes(record.code)) {
      throw new TypeError(`${label}: unknown code ${JSON.stringify(record.code)}`)
    }
    return { ok: false, code: record.code as (typeof PUBLISH_FAILURE_CODES)[number] }
  }
  throw new TypeError(`${label}: ok must be a boolean`)
}

function parseCloseResult(value: unknown): { readonly ok: true } {
  const label = 'piTuiCompanionPanel closeChannel result'
  const record = recordOf(value, label)
  exactKeys(record, ['ok'], label)
  if (record.ok !== true) throw new TypeError(`${label}: ok must be true`)
  return { ok: true }
}

function parseSendInputResult(value: unknown): CompanionPanelSendInputResult {
  const label = 'piTuiCompanionPanel sendInput result'
  const record = recordOf(value, label)
  if (record.ok === true) {
    exactKeys(record, ['ok'], label)
    return { ok: true }
  }
  if (record.ok === false) {
    exactKeys(record, ['ok', 'code'], label)
    if (typeof record.code !== 'string' || !(SEND_FAILURE_CODES as readonly string[]).includes(record.code)) {
      throw new TypeError(`${label}: unknown code ${JSON.stringify(record.code)}`)
    }
    return { ok: false, code: record.code as (typeof SEND_FAILURE_CODES)[number] }
  }
  throw new TypeError(`${label}: ok must be a boolean`)
}

function parseDownlinkEventStrict(raw: unknown): CompanionPanelDownlinkEvent {
  const label = 'piTuiCompanionPanel downlink event'
  const record = recordOf(raw, label)
  if (record.kind === 'frame') {
    exactKeysWithOptional(record, ['kind', 'seq', 'frame'], ['title', 'themeTone'], label)
    const result = validateExtensionView(record.frame)
    if (!result.ok) throw new TypeError(`${label}: ${result.reason}`)
    const title = Object.hasOwn(record, 'title') ? parseTitle(record.title) : undefined
    const themeTone = Object.hasOwn(record, 'themeTone') ? parseThemeTone(record.themeTone) : undefined
    return {
      kind: 'frame',
      seq: parseSeq(record.seq),
      frame: result.view,
      ...(title === undefined ? {} : { title }),
      ...(themeTone === undefined ? {} : { themeTone }),
    }
  }
  if (record.kind === 'closed') {
    exactKeys(record, ['kind', 'reason'], label)
    return { kind: 'closed', reason: parseCloseReason(record.reason) }
  }
  if (record.kind === 'rejected') {
    exactKeys(record, ['kind', 'code'], label)
    if (record.code !== 'channel-not-found' && record.code !== 'channel-already-attached') {
      throw new TypeError(`${label}: unknown rejected code ${JSON.stringify(record.code)}`)
    }
    return { kind: 'rejected', code: record.code }
  }
  throw new TypeError(`${label}: unknown kind ${JSON.stringify(record.kind)}`)
}

function parseUplinkEventStrict(raw: unknown): CompanionPanelUplinkEvent {
  const label = 'piTuiCompanionPanel uplink event'
  const record = recordOf(raw, label)
  if (record.kind === 'attached') {
    exactKeys(record, ['kind', 'width', 'height'], label)
    const viewport = parseViewportDimensions(record, label)
    return { kind: 'attached', width: viewport.width, height: viewport.height }
  }
  if (record.kind === 'input') {
    exactKeys(record, ['kind', 'event'], label)
    return { kind: 'input', event: validateWireInputEvent(record.event) }
  }
  if (record.kind === 'detached') {
    exactKeys(record, ['kind'], label)
    return { kind: 'detached' }
  }
  if (record.kind === 'closed') {
    exactKeys(record, ['kind', 'reason'], label)
    return { kind: 'closed', reason: parseCloseReason(record.reason) }
  }
  throw new TypeError(`${label}: unknown kind ${JSON.stringify(record.kind)}`)
}

/** Validate one RAW downlink stream frame; malformed frames return undefined. */
export function parseCompanionPanelDownlinkEvent(raw: unknown): CompanionPanelDownlinkEvent | undefined {
  try {
    return parseDownlinkEventStrict(raw)
  } catch {
    return undefined
  }
}

/** Validate one RAW uplink stream frame; malformed frames return undefined. */
export function parseCompanionPanelUplinkEvent(raw: unknown): CompanionPanelUplinkEvent | undefined {
  try {
    return parseUplinkEventStrict(raw)
  } catch {
    return undefined
  }
}

function parseResultEvent<T>(label: string, parse: (value: unknown) => T): (value: unknown) => T {
  return (value: unknown): T => {
    try {
      return parse(value)
    } catch (error) {
      throw new TypeError(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function strictCodec<T>(name: string, parse: (value: unknown) => T): TypertCodec {
  return {
    mode: 'strict',
    typeSymbol: `${PI_TUI_COMPANION_PANEL_NAMESPACE}:${name}`,
    create: () => ({ parse }),
    decode: parse,
  }
}

const CHANNEL_ID_CODEC = strictCodec('channelId', parseChannelId)
const OPEN_SPEC_CODEC = strictCodec('openSpec', parseOpenSpec)
const OPEN_RESULT_CODEC = strictCodec('openResult', parseOpenResult)
const SEQ_CODEC = strictCodec('seq', parseSeq)
const FRAME_CODEC = strictCodec('frame', (value: unknown): ExtensionView => {
  const result = validateExtensionView(value)
  if (!result.ok) throw new Error(result.reason)
  return result.view
})
const TITLE_CODEC = strictCodec('title', parseOptionalTitle)
const THEME_TONE_CODEC = strictCodec('themeTone', parseOptionalThemeTone)
const PUBLISH_RESULT_CODEC = strictCodec('publishResult', parsePublishResult)
const CLOSE_REASON_CODEC = strictCodec('closeReason', parseCloseReason)
const CLOSE_RESULT_CODEC = strictCodec('closeResult', parseCloseResult)
const VIEWPORT_CODEC = strictCodec('viewport', parseViewport)
const WIRE_INPUT_EVENT_CODEC = strictCodec('inputEvent', validateWireInputEvent)
const SEND_INPUT_RESULT_CODEC = strictCodec('sendInputResult', parseSendInputResult)
const DOWNLINK_EVENT_CODEC = strictCodec(
  'downlinkEvent',
  parseResultEvent('piTuiCompanionPanel downlink event', parseDownlinkEventStrict),
)
const UPLINK_EVENT_CODEC = strictCodec(
  'uplinkEvent',
  parseResultEvent('piTuiCompanionPanel uplink event', parseUplinkEventStrict),
)

export const PI_TUI_COMPANION_PANEL_OPEN_CHANNEL: InvocationDescriptor = {
  id: PI_TUI_COMPANION_PANEL_OPEN_CHANNEL_ENDPOINT,
  service: PI_TUI_COMPANION_PANEL_NAMESPACE,
  namespace: PI_TUI_COMPANION_PANEL_NAMESPACE,
  method: 'openChannel',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'spec', wire: 'spec', source: 'json', codec: OPEN_SPEC_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: OPEN_RESULT_CODEC,
}

export const PI_TUI_COMPANION_PANEL_PUBLISH_FRAME: InvocationDescriptor = {
  id: PI_TUI_COMPANION_PANEL_PUBLISH_FRAME_ENDPOINT,
  service: PI_TUI_COMPANION_PANEL_NAMESPACE,
  namespace: PI_TUI_COMPANION_PANEL_NAMESPACE,
  method: 'publishFrame',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'channelId', wire: 'channelId', source: 'json', codec: CHANNEL_ID_CODEC },
    { name: 'seq', wire: 'seq', source: 'json', codec: SEQ_CODEC },
    { name: 'frame', wire: 'frame', source: 'json', codec: FRAME_CODEC },
    {
      name: 'title',
      wire: 'title',
      source: 'json',
      acceptsUndefined: true,
      codec: TITLE_CODEC,
    },
    {
      name: 'themeTone',
      wire: 'themeTone',
      source: 'json',
      acceptsUndefined: true,
      codec: THEME_TONE_CODEC,
    },
  ],
  cancellation: { parameter: 'signal' },
  result: PUBLISH_RESULT_CODEC,
}

export const PI_TUI_COMPANION_PANEL_CLOSE_CHANNEL: InvocationDescriptor = {
  id: PI_TUI_COMPANION_PANEL_CLOSE_CHANNEL_ENDPOINT,
  service: PI_TUI_COMPANION_PANEL_NAMESPACE,
  namespace: PI_TUI_COMPANION_PANEL_NAMESPACE,
  method: 'closeChannel',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'channelId', wire: 'channelId', source: 'json', codec: CHANNEL_ID_CODEC },
    { name: 'reason', wire: 'reason', source: 'json', codec: CLOSE_REASON_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: CLOSE_RESULT_CODEC,
}

export const PI_TUI_COMPANION_PANEL_ATTACH_COMPANION: InvocationDescriptor = {
  id: PI_TUI_COMPANION_PANEL_ATTACH_COMPANION_ENDPOINT,
  service: PI_TUI_COMPANION_PANEL_NAMESPACE,
  namespace: PI_TUI_COMPANION_PANEL_NAMESPACE,
  method: 'attachCompanion',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'channelId', wire: 'channelId', source: 'json', codec: CHANNEL_ID_CODEC },
    { name: 'initialViewport', wire: 'initialViewport', source: 'json', codec: VIEWPORT_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: DOWNLINK_EVENT_CODEC,
}

export const PI_TUI_COMPANION_PANEL_SEND_INPUT: InvocationDescriptor = {
  id: PI_TUI_COMPANION_PANEL_SEND_INPUT_ENDPOINT,
  service: PI_TUI_COMPANION_PANEL_NAMESPACE,
  namespace: PI_TUI_COMPANION_PANEL_NAMESPACE,
  method: 'sendInput',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'channelId', wire: 'channelId', source: 'json', codec: CHANNEL_ID_CODEC },
    { name: 'event', wire: 'event', source: 'json', codec: WIRE_INPUT_EVENT_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: SEND_INPUT_RESULT_CODEC,
}

export const PI_TUI_COMPANION_PANEL_WATCH_EVENTS: InvocationDescriptor = {
  id: PI_TUI_COMPANION_PANEL_WATCH_EVENTS_ENDPOINT,
  service: PI_TUI_COMPANION_PANEL_NAMESPACE,
  namespace: PI_TUI_COMPANION_PANEL_NAMESPACE,
  method: 'watchEvents',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'channelId', wire: 'channelId', source: 'json', codec: CHANNEL_ID_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: UPLINK_EVENT_CODEC,
}

/** The minimal contribution a companion renderer process mounts: only the
 * three methods it owns, independent from the main Client's full roster. */
export const PI_TUI_COMPANION_PANEL_CLIENT_CONTRIBUTION: TypertRemoteContribution = {
  package: PI_TUI_COMPANION_PANEL_PACKAGE,
  descriptors: [
    PI_TUI_COMPANION_PANEL_ATTACH_COMPANION,
    PI_TUI_COMPANION_PANEL_SEND_INPUT,
    PI_TUI_COMPANION_PANEL_CLOSE_CHANNEL,
  ],
}
