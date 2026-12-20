/**
 * The canonical Tern terminal-identity fact (TERM_PROGRAM=tern, matched
 * case-insensitively). Lives in the Client-local capability layer so both
 * TUI projections and Client-local companion-host adapters share ONE
 * implementation without a reverse `client -> tui` dependency.
 *
 * @module @xmoon76/dsh-pi-tui/client/tern-identity
 */

/**
 * Whether the terminal identifies itself as Tern. Every other program — and
 * an absent value — is false.
 */
export function isTernTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.TERM_PROGRAM ?? '').toLowerCase() === 'tern'
}
