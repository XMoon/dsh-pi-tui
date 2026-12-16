/**
 * The ONE Host-entry shared scoped-contribution owner.
 *
 * Two independent resources live here, both bound to an EXACT live Agent:
 *
 * - the S primitive: one ordinary scoped SystemPrompt section registered in the
 *   exact Agent's own Cordis scope through the official `systemPrompt.section()`
 *   effect. rc.2 permits same-name section overrides, so this shared primitive
 *   reserves the one append per exact Agent across ACP and Native;
 * - the M owner: at most ONE exact Agent-scoped MCP reservation across every
 *   ingress (ACP View, Native hold). The reservation is synchronous, owns the
 *   mount task, the exact official lease, the retirement intent and the real
 *   terminal confirmation. The kernel (`local-acp-scoped-mcp.ts`) still owns the
 *   official Fiber/maintenance/rollback mechanics; this module only decides who
 *   owns the whole set and when it may be released.
 *
 * The owner is constructed by `local-host-entry.ts` on the settled Host root
 * Context BEFORE the root-owned PiTui Host Runtime mounts, and provided as the
 * plain root service `piTuiScopedContributionsOwner`. The ACP Session View
 * access and the private Native-contribution facade both forward to the SAME
 * instance. The owner's `agent/disposed` subscription is installed exactly once
 * and is NOT disposed by an ACP listener Off or a facade withdrawal.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote-process/local-scoped-contributions
 */

import type { AcpScopedMcpToolAuthority } from './local-acp-scoped-mcp.ts'
import {
  AcpScopedMcpError as ScopedMcpError,
  mountAcpScopedMcp,
  parseAcpMcpServers,
  retireAcpScopedMcp,
  verifyAcpScopedMcpTerminal,
  type AcpScopedMcpAgent,
  type AcpScopedMcpCurrentness,
  type AcpScopedMcpLease,
} from './local-acp-scoped-mcp.ts'
import type { Diag } from '../../runtime/process/diagnostics.ts'
import { observeSettled } from '../../runtime/process/tasks.ts'
import {
  MAX_SCOPED_SYSTEM_PROMPT_APPEND_BYTES,
  SCOPED_SYSTEM_PROMPT_APPEND_SECTION_NAME,
  SCOPED_SYSTEM_PROMPT_APPEND_SECTION_ORDER,
} from '../../runtime/remote/pi-tui-native-contributions-contract.ts'

export {
  MAX_SCOPED_SYSTEM_PROMPT_APPEND_BYTES,
  SCOPED_SYSTEM_PROMPT_APPEND_SECTION_NAME,
  SCOPED_SYSTEM_PROMPT_APPEND_SECTION_ORDER,
}

/** The root Cordis service key the Host entry provides once. */
export const PI_TUI_SCOPED_CONTRIBUTIONS_OWNER = 'piTuiScopedContributionsOwner'

/** The exact live Agent facts this owner is allowed to consume. */
export interface ScopedContributionAgent {
  readonly id: string
  readonly session: object & { readonly id: string; readonly header: { readonly cwd?: string } }
  readonly status: string
  readonly ctx: object
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  whenIdle?(): Promise<void>
}

/** One classified failure of the narrow scoped SystemPrompt seam. */
export class ScopedSystemPromptAppendError extends Error {
  readonly kind: 'unavailable' | 'registration-failed' | 'stale'

  constructor(kind: 'unavailable' | 'registration-failed' | 'stale', message: string) {
    super(message)
    this.name = 'ScopedSystemPromptAppendError'
    this.kind = kind
  }
}

/** An owner-level refusal that is not a kernel failure. */
export class ScopedContributionError extends Error {
  readonly code: 'CONFLICT' | 'UNAVAILABLE'

  constructor(code: 'CONFLICT' | 'UNAVAILABLE', message: string) {
    super(message)
    this.name = 'ScopedContributionError'
    this.code = code
  }
}

/**
 * ONE exact-Agent MCP reservation. `ready` is the mount settlement, `retire`
 * synchronously latches the retirement intent, and `retired` resolves only
 * after the real terminal facts (official Fiber closure + exact tool absence)
 * are confirmed. A rejected `ready` is always consumed by the acquiring ingress.
 */
export interface ScopedMcpReservation {
  readonly ready: Promise<void>
  retire(): void
  readonly retired: Promise<void>
}

/** The narrow Host facts the owner needs (structural; the entry supplies them). */
export interface ScopedContributionsOwnerDeps {
  /** Exact live Agent/Session identity, re-proved at every acquisition. */
  isExactLive(agent: ScopedContributionAgent, session: object): boolean
  /** The official tool readback authority, resolved per acquisition. */
  tools(): AcpScopedMcpToolAuthority | undefined
  /** Install the ONE `agent/disposed` observer; returns its disposer. */
  subscribeAgentDisposed(listener: (agent: object) => void): () => void
  /** Optional Host diagnostics; a Headless test owner may omit it. */
  diag?: Diag
  /** Test/Headless seam for the real kernel; production uses the kernel. */
  mount?(input: {
    readonly agent: AcpScopedMcpAgent
    readonly session: object
    readonly servers: readonly unknown[]
    readonly tools: AcpScopedMcpToolAuthority
    readonly stillCurrent: () => AcpScopedMcpCurrentness
    readonly signal?: AbortSignal
  }): Promise<AcpScopedMcpLease>
  retire?(lease: AcpScopedMcpLease): Promise<void>
  verifyTerminal?(lease: AcpScopedMcpLease): Promise<void>
}

interface ReservationRecord {
  readonly agent: ScopedContributionAgent
  readonly session: object
  readonly mountAbort: AbortController
  readonly ready: Promise<void>
  readonly retired: Promise<void>
  resolveReady(): void
  rejectReady(error: unknown): void
  resolveRetired(): void
  lease?: AcpScopedMcpLease
  mountTask?: Promise<void>
  retireAttempt?: Promise<void>
  retireIntent: boolean
  terminalConfirmed: boolean
  disposedAgent: boolean
  disposedVerifyAttempt: boolean
  disposedRecheckScheduled: boolean
  removeAbortListener?: () => void
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolveValue, rejectValue) => {
    resolve = resolveValue
    reject = rejectValue
  })
  return { promise, resolve, reject }
}

/** The official scoped systemPrompt seam this owner may borrow. */
interface ScopedSystemPromptLike {
  section(input: {
    readonly name: string
    readonly order: number
    readonly interpolate: boolean
    readonly text: (assembly: { readonly scope?: unknown }) => string
  }): () => void
}

function scopedSystemPromptOf(agent: ScopedContributionAgent): ScopedSystemPromptLike | undefined {
  const getter = (agent.ctx as { readonly get?: unknown }).get
  if (typeof getter !== 'function') return undefined
  const service = (getter as (name: string) => unknown).call(agent.ctx, 'systemPrompt')
  if (service === null || typeof service !== 'object') return undefined
  return typeof (service as { readonly section?: unknown }).section === 'function'
    ? service as ScopedSystemPromptLike
    : undefined
}

/** A fixed failure code read without exposing the thrown object. */
function mcpFailureCode(error: unknown): string {
  return error instanceof ScopedMcpError ? error.code : 'CLEANUP_UNCONFIRMED'
}

// The official rc.2 section registry allows same-name overrides. Retain the
// preexisting cross-ingress exclusivity without keeping disposed Agents alive.
const activePromptAppends = new WeakSet<object>()

/**
 * Register one ordinary scoped SystemPrompt section in the exact live Agent's
 * own Cordis scope. Both ingresses share this reservation; the official effect
 * still owns the section lifetime.
 */
export function registerScopedSystemPromptAppend(input: {
  readonly agent: ScopedContributionAgent
  readonly session: object
  readonly text: string
  readonly stillCurrent: () => boolean
  readonly isExactLive: (agent: ScopedContributionAgent, session: object) => boolean
}): { readonly dispose: () => void } {
  const { agent, session, text, stillCurrent, isExactLive } = input
  if (!isExactLive(agent, session) || agent.session !== session) {
    throw new ScopedSystemPromptAppendError('stale', 'the captured Agent/Session is no longer the live Host identity')
  }
  const service = scopedSystemPromptOf(agent)
  if (service === undefined) {
    throw new ScopedSystemPromptAppendError('unavailable', 'the exact Agent cannot resolve the official scoped systemPrompt service')
  }
  if (activePromptAppends.has(agent)) {
    throw new ScopedSystemPromptAppendError('registration-failed', 'the exact Agent already owns a scoped systemPrompt append')
  }
  activePromptAppends.add(agent)
  try {
    const dispose = service.section({
      name: SCOPED_SYSTEM_PROMPT_APPEND_SECTION_NAME,
      order: SCOPED_SYSTEM_PROMPT_APPEND_SECTION_ORDER,
      interpolate: false,
      // Only the exact Agent's own assembly consumes the append; a
      // sibling/child scope or a retired generation receives nothing.
      text: assembly => assembly?.scope === agent && stillCurrent() ? text : '',
    })
    let disposed = false
    return { dispose: () => {
      if (disposed) return
      disposed = true
      // The official scoped layer runs its undo BEFORE the change notification,
      // so a throwing notification still leaves the reservation cleared.
      try {
        dispose()
      } finally {
        activePromptAppends.delete(agent)
      }
    } }
  } catch {
    // The official effect has already rolled back: no live section remains.
    activePromptAppends.delete(agent)
    throw new ScopedSystemPromptAppendError('registration-failed', 'the official scoped systemPrompt section could not be registered')
  }
}

/**
 * The ONE Host-entry owner of both scoped contributions.
 */
export class ScopedContributionsOwner {
  private readonly deps: ScopedContributionsOwnerDeps
  /** Exact live Agent object -> its one unsettled MCP reservation. */
  private readonly records = new Map<object, ReservationRecord>()
  private readonly removeAgentDisposed: () => void
  private shuttingDown = false
  private disposed = false

  constructor(deps: ScopedContributionsOwnerDeps) {
    this.deps = deps
    this.removeAgentDisposed = deps.subscribeAgentDisposed(agent => { this.onAgentDisposed(agent) })
  }

  /**
   * Register one ordinary scoped SystemPrompt section in the exact live Agent's
   * own Cordis scope. The caller re-checks the returned disposer/currentness
   * responsibility; this method only resolves the official seam and proves the
   * exact identity synchronously before the official effect.
   */
  registerSystemPromptAppend(
    agent: ScopedContributionAgent,
    session: object,
    text: string,
    stillCurrent: () => boolean,
  ): { readonly dispose: () => void } {
    return registerScopedSystemPromptAppend({
      agent,
      session,
      text,
      stillCurrent,
      isExactLive: this.deps.isExactLive,
    })
  }

  /**
   * Reserve the exact Agent's ONE MCP set synchronously, before any await. A
   * second request from ANY ingress (including this one) is refused while the
   * record is pending, active, retiring or unconfirmed.
   */
  reserveMcp(input: {
    readonly agent: ScopedContributionAgent
    readonly session: object
    readonly servers: readonly unknown[]
    readonly stillCurrent: () => AcpScopedMcpCurrentness
    readonly signal?: AbortSignal
  }): ScopedMcpReservation {
    if (this.shuttingDown || this.disposed) {
      throw new ScopedContributionError('UNAVAILABLE', 'the Host is shutting down')
    }
    const { agent, session, servers, stillCurrent, signal } = input
    if (!this.deps.isExactLive(agent, session) || agent.session !== session) {
      throw new ScopedMcpError('STALE', 'the exact Host Agent/Session is no longer current')
    }
    if (this.records.has(agent)) {
      throw new ScopedContributionError('CONFLICT', 'the exact Agent already owns a scoped MCP reservation')
    }
    const tools = this.deps.tools()
    if (tools === undefined) {
      throw new ScopedContributionError('UNAVAILABLE', 'the official tool authority is unavailable')
    }
    // The complete declaration is validated synchronously before the record
    // exists, so an invalid first request never owns a reservation.
    const declarations = parseAcpMcpServers(servers)
    if (declarations.length === 0) throw new ScopedMcpError('INVALID_DECLARATION', 'at least one MCP server is required')

    const ready = deferred<void>()
    const retired = deferred<void>()
    const record: ReservationRecord = {
      agent,
      session,
      mountAbort: new AbortController(),
      ready: ready.promise,
      retired: retired.promise,
      resolveReady: () => { ready.resolve(undefined) },
      rejectReady: error => { ready.reject(error) },
      resolveRetired: () => { retired.resolve(undefined) },
      retireIntent: false,
      terminalConfirmed: false,
      disposedAgent: false,
      disposedVerifyAttempt: false,
      disposedRecheckScheduled: false,
    }
    this.records.set(agent, record)
    const abortRetirement = (): void => { this.requestRetire(record) }
    if (signal !== undefined) {
      if (signal.aborted) abortRetirement()
      else {
        signal.addEventListener('abort', abortRetirement, { once: true })
        record.removeAbortListener = () => signal.removeEventListener('abort', abortRetirement)
      }
    }
    record.mountTask = this.mountRecord(record, input.servers, tools, stillCurrent)
    return {
      ready: record.ready,
      retired: record.retired,
      retire: () => { this.requestRetire(record) },
    }
  }

  /** Revoke every pending acquisition and submit every active retirement intent. */
  quiesce(): void {
    this.shuttingDown = true
    for (const record of [...this.records.values()]) {
      record.retireIntent = true
      record.mountAbort.abort(new Error('local scoped contributions: the Host is shutting down'))
      if (record.lease !== undefined) this.startRetireAttempt(record)
    }
  }

  /**
   * After the official Host driver shutdown returns, settle the real attempts
   * and re-check every remaining record against the exact closure/absence
   * facts. Unconfirmed responsibility is reported as a real failure; the map is
   * never cleared to fake a successful cleanup.
   */
  async settleAfterShutdown(): Promise<readonly unknown[]> {
    const errors: unknown[] = []
    const records = [...this.records.values()]
    for (const record of records) {
      record.retireIntent = true
      record.mountAbort.abort(new Error('local scoped contributions: the Host is shutting down'))
    }
    await Promise.allSettled(records.map(record => record.mountTask))
    await Promise.allSettled(records.map(record => record.retireAttempt))
    for (const record of [...this.records.values()]) {
      if (record.terminalConfirmed) continue
      if (record.lease === undefined) {
        if (record.mountTask !== undefined) {
          // The mount task settled without a lease; there is no residual.
          this.confirmRecord(record)
          continue
        }
        errors.push(new Error('local scoped contributions: the MCP mount did not settle after Host shutdown'))
        continue
      }
      try {
        await this.verifyKernel(record.lease)
        this.confirmRecord(record)
      } catch (error) {
        errors.push(error)
      }
    }
    return errors
  }

  /** Remove the ONE `agent/disposed` subscription (process teardown only). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.removeAgentDisposed()
  }

  private mountRecord(
    record: ReservationRecord,
    servers: readonly unknown[],
    tools: AcpScopedMcpToolAuthority,
    stillCurrent: () => AcpScopedMcpCurrentness,
  ): Promise<void> {
    return (async () => {
      try {
        const lease = await (this.deps.mount ?? mountAcpScopedMcp)({
          agent: record.agent as unknown as AcpScopedMcpAgent,
          session: record.session,
          servers,
          tools,
          stillCurrent: () => this.currentness(record, stillCurrent),
          signal: record.mountAbort.signal,
        })
        record.lease = lease
        if (record.retireIntent || this.shuttingDown) {
          record.rejectReady(new ScopedMcpError('STALE', 'the scoped MCP admission was retired before it became ready'))
          this.startRetireAttempt(record)
          return
        }
        record.resolveReady()
      } catch (error) {
        const lease = error instanceof ScopedMcpError ? error.lease : undefined
        if (lease !== undefined) record.lease = lease
        record.rejectReady(error)
        if (lease !== undefined) {
          // A failed mount may still own a real residual (unconfirmed rollback):
          // keep the record and let the SAME attempt/terminal facts settle it.
          this.startRetireAttempt(record)
          return
        }
        // The kernel rejected without a lease: it owns no Fiber, so the mount
        // task itself is the clean no-residual proof even after a pending
        // retire/root abort. Releasing here prevents a permanent CONFLICT.
        this.confirmRecord(record)
      }
    })()
  }

  private currentness(record: ReservationRecord, stillCurrent: () => AcpScopedMcpCurrentness): AcpScopedMcpCurrentness {
    if (record.retireIntent || record.disposedAgent || this.shuttingDown || this.disposed
      || record.mountAbort.signal.aborted) return 'stale'
    return stillCurrent()
  }

  private requestRetire(record: ReservationRecord): void {
    if (record.terminalConfirmed || record.retireIntent) {
      if (record.lease !== undefined && record.retireAttempt === undefined && !record.terminalConfirmed) {
        this.startRetireAttempt(record)
      }
      return
    }
    record.retireIntent = true
    record.mountAbort.abort(new Error('local scoped contributions: the scoped MCP reservation was retired'))
    if (record.lease !== undefined) this.startRetireAttempt(record)
  }

  private startRetireAttempt(record: ReservationRecord): void {
    if (record.terminalConfirmed || record.retireAttempt !== undefined || record.lease === undefined) return
    const lease = record.lease
    if (record.disposedAgent) {
      // The Agent's own Fiber is already terminal. A maintenance-based retire
      // would wait on a dead Agent forever; the official closure/tool-absence
      // facts are the only remaining proof and need no maintenance window.
      record.disposedVerifyAttempt = true
      record.retireAttempt = (async () => {
        try {
          await this.verifyKernel(lease)
          this.confirmRecord(record)
        } catch (error) {
          this.deps.diag?.warn('local scoped contributions: disposed-Agent MCP terminal unconfirmed', {
            code: mcpFailureCode(error),
          })
        }
      })()
      return
    }
    const attempt = (async () => {
      try {
        await (this.deps.retire ?? retireAcpScopedMcp)(lease)
      } catch (error) {
        // The real terminal facts are not confirmed. Keep the exact record and
        // lease fenced; a later genuine terminal event performs ONE authoritative
        // recheck — never a repeated unsafe dispose attempt.
        this.deps.diag?.warn('local scoped contributions: MCP retirement unconfirmed', { code: mcpFailureCode(error) })
        this.recheckDisposedTerminal(record)
        return
      }
      this.confirmRecord(record)
    })()
    record.retireAttempt = attempt
  }

  private onAgentDisposed(agent: object): void {
    let record = this.records.get(agent)
    if (record === undefined) {
      // A traceable service proxy need not be the same JS object as the event
      // payload while designating the same exact Agent lifetime.
      const eventAgent = agent as { readonly id?: unknown; readonly session?: unknown }
      const id = eventAgent.id
      if (typeof id === 'string') {
        for (const candidate of this.records.values()) {
          if (candidate.agent.id === id && candidate.session === eventAgent.session) {
            record = candidate
            break
          }
        }
      }
    }
    if (record === undefined) return
    record.disposedAgent = true
    this.requestRetire(record)
    if (record.retireAttempt !== undefined) {
      // The exact in-flight attempt owns the next observation; after it settles
      // this performs ONE authoritative recheck when the event arrived late.
      observeSettled(record.retireAttempt, () => { this.recheckDisposedTerminal(record) })
      return
    }
    if (record.mountTask !== undefined) {
      observeSettled(record.mountTask, () => { this.recheckDisposedTerminal(record) })
      return
    }
    this.recheckDisposedTerminal(record)
  }

  /**
   * Re-check an Agent-disposed record against the exact Fiber closure and tool
   * absence, without any maintenance call. The event itself is never terminal.
   */
  private recheckDisposedTerminal(record: ReservationRecord): void {
    if (!record.disposedAgent || record.terminalConfirmed || record.retireAttempt === undefined) return
    // The disposed direct verification is already the ONE authoritative check;
    // a rejected single check keeps the record fenced without a second look.
    if (record.disposedVerifyAttempt) return
    if (record.disposedRecheckScheduled) return
    record.disposedRecheckScheduled = true
    const attempt = record.retireAttempt
    observeSettled(attempt, async () => {
      if (record.terminalConfirmed || record.lease === undefined) return
      try {
        await this.verifyKernel(record.lease)
        this.confirmRecord(record)
      } catch (error) {
        this.deps.diag?.warn('local scoped contributions: MCP terminal recheck unconfirmed', { code: mcpFailureCode(error) })
      }
    })
  }

  private async verifyKernel(lease: AcpScopedMcpLease): Promise<void> {
    await (this.deps.verifyTerminal ?? verifyAcpScopedMcpTerminal)(lease)
  }

  private confirmRecord(record: ReservationRecord): void {
    if (record.terminalConfirmed) return
    record.terminalConfirmed = true
    record.removeAbortListener?.()
    record.removeAbortListener = undefined
    if (this.records.get(record.agent) === record) this.records.delete(record.agent)
    record.resolveRetired()
  }
}
