/**
 * The private `piTuiNativeContributions` Remote STREAM contract: TWO handwritten
 * invocation descriptors that BOTH the Host facade and the Client contribution
 * derive from, so a namespace/method/parameter/frame drift is impossible by
 * construction.
 *
 * ```text
 * endpoint   @xmoon76/dsh-pi-tui#piTuiNativeContributions/holdSystemPrompt
 * endpoint   @xmoon76/dsh-pi-tui#piTuiNativeContributions/holdMcp
 * service    piTuiNativeContributions   (Host Cordis service key)
 * namespace  piTuiNativeContributions   (wire namespace)
 * method     holdSystemPrompt(sessionId, text, signal)
 * method     holdMcp(sessionId, servers, signal)
 * mode       stream
 * result     {kind:'ready'} | {kind:'refused', code}
 * ```
 *
 * The stream produces exactly ONE positive `ready` frame and then waits for a
 * real cancel/withdrawal/Agent terminal. A refusal is ONE `refused` frame with
 * a fixed stable code followed by the end of the stream; it is never `ready`.
 * There is no progress, heartbeat, token, release receipt or second uplink.
 *
 * DOWNLINK CODEC HONESTY (same installed Gateway contract as the terminal
 * progress stream): stream items are forwarded RAW, so the Client MUST validate
 * every item with `parseNativeContributionFrame` before trusting it. The
 * descriptor's result codec is the Host-side declaration, not a Client decode.
 *
 * The descriptors are registered EXPLICITLY on the Host (`ctx.typert.register`)
 * and mounted EXPLICITLY on the Client (`ctx.remote.$mount`) as part of the
 * package's ONE contribution — never discovered from source-mode decorators,
 * never generated, never a second literal.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-native-contributions-contract
 */

import type {
  InvocationDescriptor,
  RemoteStreamHandle,
  TypertCodec,
} from '@deepseek-ai/dsh-typert-protocol'

/** The npm package that owns the private Remote methods. */
export const PI_TUI_NATIVE_CONTRIBUTIONS_PACKAGE = '@xmoon76/dsh-pi-tui'

/** The wire namespace (and Host Cordis service key) of the private streams. */
export const PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE = 'piTuiNativeContributions'

/**
 * The ONE literal scoped SystemPrompt append budget in UTF-8 bytes. It is the
 * commit-time public input bound for both the Native entry and the Host; the
 * ACP transport frame keeps its own separate input bound.
 */
export const MAX_SCOPED_SYSTEM_PROMPT_APPEND_BYTES = 1024 * 1024

/** The S hold endpoint's stable identity. */
export const PI_TUI_NATIVE_HOLD_SYSTEM_PROMPT_ENDPOINT =
  '@xmoon76/dsh-pi-tui#piTuiNativeContributions/holdSystemPrompt'

/** The M hold endpoint's stable identity. */
export const PI_TUI_NATIVE_HOLD_MCP_ENDPOINT = '@xmoon76/dsh-pi-tui#piTuiNativeContributions/holdMcp'

/** One ordered name/value pair carried by the public MCP declaration. */
export interface NativeScopedMcpEntry {
  readonly name: string
  readonly value: string
}

/**
 * One standard stdio or Streamable-HTTP MCP server declaration accepted by the
 * Native entry. This is the public DTO only; the Host remains the authority for
 * capacity, normalized-name uniqueness, path/URL/header validity and the real
 * Agent-scoped mount.
 */
export type NativeScopedMcpServer =
  | {
    readonly name: string
    readonly command: string
    readonly args: readonly string[]
    readonly env: readonly NativeScopedMcpEntry[]
  }
  | {
    readonly name: string
    readonly type: 'http'
    readonly url: string
    readonly headers: readonly NativeScopedMcpEntry[]
  }

/**
 * The fixed Host refusal vocabulary. A refusal is a proven pre-ready Host
 * decision, never a raw error or any caller content.
 */
export const NATIVE_CONTRIBUTION_REFUSAL_CODES = [
  'NATIVE_CONTRIBUTION_UNAVAILABLE',
  'NATIVE_CONTRIBUTION_STALE',
  'NATIVE_CONTRIBUTION_CONFLICT',
  'NATIVE_CONTRIBUTION_INVALID',
  'NATIVE_CONTRIBUTION_BUSY',
  'NATIVE_CONTRIBUTION_START_FAILED',
  'NATIVE_CONTRIBUTION_CLEANUP_UNCONFIRMED',
] as const

export type NativeContributionRefusalCode = (typeof NATIVE_CONTRIBUTION_REFUSAL_CODES)[number]

/** One downlink frame of either contribution stream. */
export type NativeContributionFrame =
  | { readonly kind: 'ready' }
  | { readonly kind: 'refused'; readonly code: NativeContributionRefusalCode }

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

/** Validate and detach ONE ordered name/value list. */
function parseEntryList(value: unknown, label: string): readonly NativeScopedMcpEntry[] {
  if (!Array.isArray(value)) throw new TypeError(`${label}: expected an array`)
  return value.map(entry => {
    const record = recordOf(entry, label)
    exactKeys(record, ['name', 'value'], label)
    if (typeof record.name !== 'string' || typeof record.value !== 'string') {
      throw new TypeError(`${label}: entries require string name and value`)
    }
    return { name: record.name, value: record.value }
  })
}

/**
 * Validate and detach ONE public MCP declaration. This is the public DTO shape
 * only: the Host re-validates the complete authoritative declaration (count,
 * normalized names, absolute command, URL/header legality) before any effect.
 */
export function parseNativeScopedMcpServer(value: unknown): NativeScopedMcpServer {
  const record = recordOf(value, 'piTuiNativeContributions server')
  if (record.type === 'http') {
    exactKeys(record, ['name', 'type', 'url', 'headers'], 'piTuiNativeContributions HTTP server')
    if (typeof record.name !== 'string' || typeof record.url !== 'string') {
      throw new TypeError('piTuiNativeContributions HTTP server requires string name and url')
    }
    return {
      name: record.name,
      type: 'http',
      url: record.url,
      headers: parseEntryList(record.headers, 'piTuiNativeContributions HTTP headers'),
    }
  }
  exactKeys(record, ['name', 'command', 'args', 'env'], 'piTuiNativeContributions stdio server')
  if (typeof record.name !== 'string' || typeof record.command !== 'string') {
    throw new TypeError('piTuiNativeContributions stdio server requires string name and command')
  }
  if (!Array.isArray(record.args) || record.args.some(arg => typeof arg !== 'string')) {
    throw new TypeError('piTuiNativeContributions stdio server requires a string args array')
  }
  return {
    name: record.name,
    command: record.command,
    args: [...record.args as readonly string[]],
    env: parseEntryList(record.env, 'piTuiNativeContributions stdio env'),
  }
}

/** Validate and detach the complete public declaration list (order preserved). */
export function parseNativeScopedMcpServers(value: unknown): readonly NativeScopedMcpServer[] {
  if (!Array.isArray(value)) throw new TypeError('piTuiNativeContributions servers: expected an array')
  return value.map(parseNativeScopedMcpServer)
}

/** Validate one downlink frame (the installed Gateway does not decode it). */
export function parseNativeContributionFrame(value: unknown): NativeContributionFrame {
  const record = recordOf(value, 'piTuiNativeContributions frame')
  if (record.kind === 'ready') {
    exactKeys(record, ['kind'], 'piTuiNativeContributions ready frame')
    return { kind: 'ready' }
  }
  if (record.kind === 'refused') {
    exactKeys(record, ['kind', 'code'], 'piTuiNativeContributions refused frame')
    if (!NATIVE_CONTRIBUTION_REFUSAL_CODES.includes(record.code as NativeContributionRefusalCode)) {
      throw new TypeError(`piTuiNativeContributions refused frame: unknown code ${JSON.stringify(record.code)}`)
    }
    return { kind: 'refused', code: record.code as NativeContributionRefusalCode }
  }
  throw new TypeError('piTuiNativeContributions frame: kind must be ready or refused')
}

function strictStringCodec(typeSymbol: string): TypertCodec {
  return {
    mode: 'strict',
    typeSymbol,
    create: () => ({
      parse: (value: unknown): string => {
        if (typeof value !== 'string') throw new TypeError(`${typeSymbol}: the wire value must be a string`)
        return value
      },
    }),
  }
}

const FRAME_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: '@xmoon76/dsh-pi-tui#piTuiNativeContributions:frame',
  create: () => ({ parse: parseNativeContributionFrame }),
  decode: parseNativeContributionFrame,
}

const SERVERS_CODEC: TypertCodec = {
  mode: 'strict',
  typeSymbol: '@xmoon76/dsh-pi-tui#piTuiNativeContributions/servers',
  create: () => ({ parse: parseNativeScopedMcpServers }),
  decode: parseNativeScopedMcpServers,
}

const SESSION_ID_CODEC = strictStringCodec('@xmoon76/dsh-pi-tui#piTuiNativeContributions:sessionId')
const TEXT_CODEC = strictStringCodec('@xmoon76/dsh-pi-tui#piTuiNativeContributions:text')

/** The S hold invocation both contributions derive from. */
export const PI_TUI_NATIVE_HOLD_SYSTEM_PROMPT: InvocationDescriptor = {
  id: PI_TUI_NATIVE_HOLD_SYSTEM_PROMPT_ENDPOINT,
  service: PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE,
  namespace: PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE,
  method: 'holdSystemPrompt',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'sessionId', wire: 'sessionId', source: 'json', codec: SESSION_ID_CODEC },
    { name: 'text', wire: 'text', source: 'json', codec: TEXT_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: FRAME_CODEC,
}

/** The M hold invocation both contributions derive from. */
export const PI_TUI_NATIVE_HOLD_MCP: InvocationDescriptor = {
  id: PI_TUI_NATIVE_HOLD_MCP_ENDPOINT,
  service: PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE,
  namespace: PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE,
  method: 'holdMcp',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [
    { name: 'sessionId', wire: 'sessionId', source: 'json', codec: SESSION_ID_CODEC },
    { name: 'servers', wire: 'servers', source: 'json', codec: SERVERS_CODEC },
  ],
  cancellation: { parameter: 'signal' },
  result: FRAME_CODEC,
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    'piTuiNativeContributions/holdSystemPrompt': (
      sessionId: string,
      text: string,
      signal?: AbortSignal,
    ) => RemoteStreamHandle<NativeContributionFrame, never>
    'piTuiNativeContributions/holdMcp': (
      sessionId: string,
      servers: readonly NativeScopedMcpServer[],
      signal?: AbortSignal,
    ) => RemoteStreamHandle<NativeContributionFrame, never>
  }

  interface TypertRemoteNamespaceMap {
    'piTuiNativeContributions': {
      holdSystemPrompt: (
        sessionId: string,
        text: string,
        signal?: AbortSignal,
      ) => RemoteStreamHandle<NativeContributionFrame, never>
      holdMcp: (
        sessionId: string,
        servers: readonly NativeScopedMcpServer[],
        signal?: AbortSignal,
      ) => RemoteStreamHandle<NativeContributionFrame, never>
    }
  }
}
