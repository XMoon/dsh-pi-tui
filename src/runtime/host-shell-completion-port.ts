/** Host-owned, read-only completion facts for one live Session. */
export type HostShellCompletionRequest =
  | { readonly kind: 'commands'; readonly prefix: string }
  | { readonly kind: 'variables'; readonly prefix: string }
  | { readonly kind: 'subcommands'; readonly command: string; readonly prefix: string }
  | { readonly kind: 'paths'; readonly prefix: string }

/**
 * The MUTUALLY EXCLUSIVE completion target the caller resolved from its
 * CURRENT Host scope: one exact live Session or the explicit absence of one.
 * There is no optional sessionId pair, so a both/none ambiguity cannot cross
 * the port. `selectionRevision` stays a Client-local admission epoch and never
 * becomes a target here.
 */
export type HostShellCompletionTarget =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'unselected' }

export type HostShellCompletionOutcome =
  | { readonly kind: 'ok'; readonly candidates: readonly string[] }
  | { readonly kind: 'unavailable'; readonly reason: string }

/** The Host shell's literal-path grammar the Client must use when accepting
 * one of THIS port's Host path candidates. It is an adapter-local presentation
 * fact, never a wire field and never inferred from the Client OS. */
export type HostShellPathLiteralDialect = 'bash' | 'powershell'

export interface HostShellCompletionPort {
  /** The literal-path grammar of the Host shell behind this port. */
  readonly pathLiteralDialect: HostShellPathLiteralDialect
  complete(input: {
    readonly target: HostShellCompletionTarget
    readonly request: HostShellCompletionRequest
    readonly signal: AbortSignal
  }): Promise<HostShellCompletionOutcome>
}
