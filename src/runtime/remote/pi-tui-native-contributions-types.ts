/**
 * The public DTOs of the private Native scoped-contribution surface.
 *
 * The wire contract also consumes these shapes; keeping the public declarations
 * in this small module prevents the packaged `native-client.d.mts` from
 * inlining the internal descriptor/parser region.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-native-contributions-types
 */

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
