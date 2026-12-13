/**
 * The private `piTuiNativeContributions` Host facade.
 *
 * This is the typed Remote facade for the Host-entry-owned
 * `piTuiScopedContributionsOwner`. It owns NO resource itself: the S section is
 * registered through the shared primitive and retired by this facade's exact
 * disposer, and the M set is reserved/retired through the shared owner. The
 * official Agent/Session registries remain the sole live identity authority and
 * the official kernel remains the only MCP mount/retirement implementation.
 *
 * The two methods are ordinary synchronous entry points that capture the
 * per-call `ctx.invocation`, the actual peer/signal, the facade lifetime and the
 * current owner BEFORE returning the async generator. Reading the invocation
 * inside the generator after a yield would observe a changed call context.
 *
 * A stream yields exactly ONE `{kind:'ready'}` OR one `{kind:'refused', code}`,
 * never both and never a second ready. After `ready` it waits for a real
 * caller-cancel/facade-withdrawal/Agent-terminal and then retires the exact
 * responsibility. The facade never awaits whole-Agent idle or remote MCP
 * cleanup on the cancellation path; the Host-entry owner keeps that obligation
 * and the Host stop re-checks the real terminal facts after the official
 * driver returns.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/native-contributions
 */

import { symbols, type Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import {
  PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE,
  type NativeContributionFrame,
  type NativeContributionRefusalCode,
  type NativeScopedMcpServer,
} from '../../../runtime/remote/pi-tui-native-contributions-contract.ts'
import {
  MAX_SCOPED_SYSTEM_PROMPT_APPEND_BYTES,
  PI_TUI_SCOPED_CONTRIBUTIONS_OWNER,
  type ScopedContributionAgent,
  type ScopedContributionsOwner,
  type ScopedMcpReservation,
} from '../../remote-process/local-scoped-contributions.ts'

/** The narrow live registries this facade resolves per call. */
export interface NativeContributionsHostDeps {
  agents(): { get(sessionId: string): unknown } | undefined
  sessions(): { get(sessionId: string): unknown } | undefined
}

/** The exact live Agent facts the facade needs from the registry. */
type LiveAgentFacts = ScopedContributionAgent

/** A fixed refusal frame. */
function refused(code: NativeContributionRefusalCode): NativeContributionFrame {
  return { kind: 'refused', code }
}

/**
 * Map one shared-owner/kernel failure onto the fixed public refusal code.
 *
 * The owner and the kernel live in the Host entry bundle while this facade is
 * the root-runtime bundle: their error CLASS identities are intentionally not
 * shared across those bundles. The stable `code` discriminator is the only
 * cross-bundle contract, so never use `instanceof` here.
 */
function refusalOf(error: unknown): NativeContributionRefusalCode {
  const code = typeof error === 'object' && error !== null && typeof (error as { readonly code?: unknown }).code === 'string'
    ? (error as { readonly code: string }).code
    : undefined
  switch (code) {
    case 'CONFLICT':
      return 'NATIVE_CONTRIBUTION_CONFLICT'
    case 'UNAVAILABLE':
      return 'NATIVE_CONTRIBUTION_UNAVAILABLE'
    case 'INVALID_DECLARATION':
    case 'NAME_CONFLICT':
      return 'NATIVE_CONTRIBUTION_INVALID'
    case 'AGENT_BUSY':
      return 'NATIVE_CONTRIBUTION_BUSY'
    case 'STALE':
      return 'NATIVE_CONTRIBUTION_STALE'
    case 'START_FAILED':
      return 'NATIVE_CONTRIBUTION_START_FAILED'
    case 'CLEANUP_UNCONFIRMED':
      return 'NATIVE_CONTRIBUTION_CLEANUP_UNCONFIRMED'
    default:
      return 'NATIVE_CONTRIBUTION_START_FAILED'
  }

}

export class NativeContributionsHostService extends TypertRemoteService {
  static readonly inject = ['typert']

  private readonly deps: NativeContributionsHostDeps
  /** One facade lifetime: a root-runtime withdrawal ends every hold it created. */
  private readonly facadeLifetime = new AbortController()

  constructor(ctx: Context, deps: NativeContributionsHostDeps) {
    super(ctx, PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE)
    this.deps = deps
    ctx.effect(() => () => {
      this.facadeLifetime.abort(new Error('piTuiNativeContributions: the Host facade was withdrawn'))
    }, 'pi-tui-native-contributions-lifetime')
  }

  /**
   * Hold one ordinary literal SystemPrompt append on the exact live Agent.
   * The per-call invocation is captured here, before the generator exists.
   */
  holdSystemPrompt(
    sessionId: string,
    text: string,
    signal?: AbortSignal,
  ): AsyncIterableIterator<NativeContributionFrame> {
    const invocation = this.captureInvocation()
    const lifetime = this.lifetimeOf(invocation, signal)
    return this.streamSystemPrompt(sessionId, text, lifetime)
  }

  /** Hold one exact-Agent scoped MCP set through the shared Host-entry owner. */
  holdMcp(
    sessionId: string,
    servers: readonly NativeScopedMcpServer[],
    signal?: AbortSignal,
  ): AsyncIterableIterator<NativeContributionFrame> {
    const invocation = this.captureInvocation()
    const lifetime = this.lifetimeOf(invocation, signal)
    return this.streamMcp(sessionId, servers, lifetime)
  }

  private captureInvocation(): RemoteInvocation {
    const invocation = this.ctx.invocation
    if (invocation === undefined || invocation.peer.principal.kind !== 'owner'
      || invocation.signal.aborted || invocation.peer.signal.aborted) {
      throw new Error('piTuiNativeContributions: the method requires a live authenticated Owner invocation')
    }
    return invocation
  }

  private lifetimeOf(invocation: RemoteInvocation, signal: AbortSignal | undefined): AbortSignal {
    return AbortSignal.any([
      invocation.signal,
      invocation.peer.signal,
      this.facadeLifetime.signal,
      ...signal === undefined ? [] : [signal],
    ])
  }

  private owner(): ScopedContributionsOwner | undefined {
    return this.ctx.reflect.get(PI_TUI_SCOPED_CONTRIBUTIONS_OWNER) as ScopedContributionsOwner | undefined
  }

  private liveAgent(sessionId: string): LiveAgentFacts | undefined {
    const agent = this.deps.agents()?.get(sessionId)
    const session = this.deps.sessions()?.get(sessionId)
    if (agent === undefined || session === undefined) return undefined
    if ((agent as { readonly session?: unknown }).session !== session) return undefined
    if ((agent as { readonly id?: unknown }).id !== sessionId) return undefined
    return agent as LiveAgentFacts
  }

  private isExactLive(agent: LiveAgentFacts, session: object): boolean {
    return this.deps.agents()?.get(agent.id) === agent
      && this.deps.sessions()?.get(agent.id) === session
      && agent.session === session
  }

  /**
   * Wait for the real end of ONE hold: caller/carrier cancellation, facade
   * withdrawal or the exact Agent's disposal. It is event-driven and never a
   * timer or a second stream frame.
   */
  private waitTerminal(agent: LiveAgentFacts, signal: AbortSignal): Promise<void> {
    return new Promise<void>(resolve => {
      let settled = false
      let removeDisposed = (): void => {}
      const finish = (): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', finish)
        removeDisposed()
        resolve()
      }
      const unwrap = <T>(value: T): T => (value as { readonly [symbols.original]?: T })[symbols.original] ?? value
      const exactAgent = unwrap(agent)
      const removeDisposedRegistration = this.ctx.on('agent/disposed', payload => {
        // A traceable service proxy need not be the same JS object as the event
        // payload. The Agent's own Session object identifies one exact
        // lifetime; a replacement Agent with the same id gets a new Session.
        const disposed = unwrap(payload.agent as { readonly id?: unknown; readonly session?: unknown })
        if (disposed === exactAgent
          || (disposed.id === exactAgent.id && unwrap(disposed.session) === unwrap(exactAgent.session))) finish()
      }, { global: true })
      removeDisposed = () => { removeDisposedRegistration() }
      if (signal.aborted) {
        finish()
        return
      }
      signal.addEventListener('abort', finish, { once: true })
    })
  }
  private async *streamSystemPrompt(
    sessionId: string,
    text: string,
    signal: AbortSignal,
  ): AsyncGenerator<NativeContributionFrame, void, unknown> {
    let visible = false
    let dispose: (() => void) | undefined
    try {
      const owner = this.owner()
      if (owner === undefined) {
        yield refused('NATIVE_CONTRIBUTION_UNAVAILABLE')
        return
      }
      const agent = this.liveAgent(sessionId)
      if (agent === undefined) {
        yield refused('NATIVE_CONTRIBUTION_STALE')
        return
      }
      if (typeof text !== 'string' || text.length === 0
        || Buffer.byteLength(text, 'utf8') > MAX_SCOPED_SYSTEM_PROMPT_APPEND_BYTES) {
        yield refused('NATIVE_CONTRIBUTION_INVALID')
        return
      }
      try {
        dispose = owner.registerSystemPromptAppend(agent, agent.session, text, () => {
          return visible && !signal.aborted && this.isExactLive(agent, agent.session)
        }).dispose
      } catch (error) {
        const kind = error instanceof Error && 'kind' in error ? (error as { readonly kind: string }).kind : 'registration-failed'
        yield refused(kind === 'stale'
          ? 'NATIVE_CONTRIBUTION_STALE'
          : kind === 'unavailable'
            ? 'NATIVE_CONTRIBUTION_UNAVAILABLE'
            : 'NATIVE_CONTRIBUTION_START_FAILED')
        return
      }
      if (signal.aborted || !this.isExactLive(agent, agent.session)) return
      // Register the terminal observation BEFORE the ready yield: the consumer
      // may receive the frame and the real terminal in the same scheduler turn.
      const terminal = this.waitTerminal(agent, signal)
      visible = true
      yield { kind: 'ready' }
      await terminal
    } finally {
      visible = false
      try {
        dispose?.()
      } catch {
        this.ctx.logger('piTuiNativeContributions').warn('system prompt append retirement notification failed')
      }
    }
  }

  private async *streamMcp(
    sessionId: string,
    servers: readonly NativeScopedMcpServer[],
    signal: AbortSignal,
  ): AsyncGenerator<NativeContributionFrame, void, unknown> {
    let reservation: ScopedMcpReservation | undefined
    try {
      const owner = this.owner()
      if (owner === undefined) {
        yield refused('NATIVE_CONTRIBUTION_UNAVAILABLE')
        return
      }
      const agent = this.liveAgent(sessionId)
      if (agent === undefined) {
        yield refused('NATIVE_CONTRIBUTION_STALE')
        return
      }
      if (!Array.isArray(servers) || servers.length === 0) {
        yield refused('NATIVE_CONTRIBUTION_INVALID')
        return
      }
      try {
        reservation = owner.reserveMcp({
          agent,
          session: agent.session,
          servers,
          stillCurrent: () => {
            if (signal.aborted || !this.isExactLive(agent, agent.session)) return 'stale'
            return 'current'
          },
          signal,
        })
      } catch (error) {
        yield refused(refusalOf(error))
        return
      }
      try {
        await reservation.ready
      } catch (error) {
        reservation.retire()
        if (!signal.aborted) yield refused(refusalOf(error))
        return
      }
      if (signal.aborted) {
        reservation.retire()
        return
      }
      if (!this.isExactLive(agent, agent.session)) {
        reservation.retire()
        yield refused('NATIVE_CONTRIBUTION_STALE')
        return
      }
      // Register the terminal observation BEFORE the ready yield so an Agent
      // disposal in the ready frame's wake-up window is never lost.
      const terminal = Promise.race([this.waitTerminal(agent, signal), reservation.retired])
      yield { kind: 'ready' }
      await terminal
    } finally {
      reservation?.retire()
    }
  }
}
