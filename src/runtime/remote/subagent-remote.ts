/**
 * Experimental Remote implementation of the semantic SubagentPort (D2.2).
 *
 * Continuation prompts use the official generated `subagents.prompt` Remote with
 * the rc.2 request vocabulary — caller-minted `requestId`, the child address,
 * delivery, prompt parts and the sampled Client zone. The viewer's parent
 * relation stays a Client-side currentness fact and is never sent as a Host
 * authorization claim (rc.2 removed `parentSessionId`/`mode` from the request).
 * Interruption uses `subagents.interruptByUser(child)`, the official user
 * interrupt whose target authorization is the Host's. The adapter never calls
 * `ClientSessions.openSubagent()` merely to send or stop a child, and never
 * infers parent authority from UI nesting.
 *
 * The request identity is minted once, before the call, per human submit — a
 * retry that represents a new submit mints a fresh id, and an indeterminate
 * outcome is never replayed automatically with a new identity.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/subagent-remote
 */

import { randomUUID } from 'node:crypto'
import { classifySubagentPromptSettlement } from '../subagent-outcome.ts'
import type {
  SubagentInterruptOutcome,
  SubagentInterruptRequest,
  SubagentPromptContentPart,
  SubagentPromptContext,
  SubagentPromptOutcome,
  SubagentPort,
} from '../subagent-port.ts'
import { isRemoteBusinessRefusalCode } from '../write-outcome.ts'
import { remoteFailureMessage } from './write-failure.ts'

/** Structural official `RemoteResult`. */
export type RemoteSubagentResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }

/** The rc.2 official `subagents.prompt` request (the child address only). */
export interface RemoteSubagentPromptRequest {
  readonly requestId: string
  readonly childSessionId: string
  readonly delivery: 'queue' | 'steer'
  readonly content: readonly SubagentPromptContentPart[]
  readonly clientTimeZone?: string
}

/** The official generated subagent control Remote face consumed here. */
export interface RemoteSubagentSource {
  prompt(
    request: RemoteSubagentPromptRequest,
    signal?: AbortSignal,
  ): Promise<RemoteSubagentResult<{ readonly messageId: unknown }>>
  interruptByUser(
    childSessionId: string,
  ): Promise<RemoteSubagentResult<{ readonly accepted: true }>>
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function classifyInterruptFailure(error: unknown): SubagentInterruptOutcome {
  const message = remoteFailureMessage(error)
  const code = errorCode(error)
  switch (code) {
    case 'subagent/not-resumable':
    case 'subagent/delivery-unavailable':
      return { kind: 'rejected', reason: { kind: 'unavailable', message } }
    case 'subagent/unauthorized':
    case 'UNAUTHORIZED':
      return { kind: 'rejected', reason: { kind: 'unauthorized', message } }
    default:
      // A proven refusal (domain code, bad request, or a pre-invocation Gateway
      // infrastructure code) is rejected; a carrier/internal/result failure
      // after dispatch may already have stopped the child and stays
      // indeterminate — never a proven no-op and never a blind retry.
      return isRemoteBusinessRefusalCode(code)
        ? { kind: 'rejected', reason: { kind: 'error', message } }
        : { kind: 'indeterminate', message }
  }
}

/** Map a failed viewer prompt onto the port outcome: a proven refusal keeps
 * its reason; an ambiguous post-dispatch failure is `indeterminate`. */
function promptOutcomeOf(error: unknown): SubagentPromptOutcome {
  const settlement = classifySubagentPromptSettlement(error)
  return settlement.kind === 'rejected'
    ? { kind: 'rejected', reason: settlement.reason }
    : settlement
}

/** The experimental Remote subagent port. */
export class RemoteSubagentPort implements SubagentPort {
  private readonly subagents: RemoteSubagentSource
  /** Canonicalization is async, so serialize calls per parent/child target
   * before the official prompt admission observes them — the same ordering
   * invariant the Direct adapter preserves. */
  private readonly promptTails = new Map<string, Promise<void>>()

  private readonly archiveEligibility: (sessionId: string) => import('../session-workspace-facts-port.ts').SessionArchiveEligibility

  constructor(
    subagents: RemoteSubagentSource,
    archiveEligibility?: (sessionId: string) => import('../session-workspace-facts-port.ts').SessionArchiveEligibility,
  ) {
    this.subagents = subagents
    this.archiveEligibility = archiveEligibility ?? (() => 'current')
  }

  prompt(
    request: {
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly delivery: 'queue' | 'steer'
      readonly content: readonly SubagentPromptContentPart[]
    },
    context: SubagentPromptContext,
  ): Promise<SubagentPromptOutcome> {
    const key = `${request.parentSessionId}\u0000${request.childSessionId}`
    const predecessor = this.promptTails.get(key) ?? Promise.resolve()
    let releaseTail!: () => void
    const turn = new Promise<void>(resolve => { releaseTail = resolve })
    this.promptTails.set(key, turn)
    return predecessor.then(async () => {
      try {
        return await this.deliver(request, context)
      } finally {
        releaseTail()
        if (this.promptTails.get(key) === turn) this.promptTails.delete(key)
      }
    })
  }

  private async deliver(
    request: {
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly delivery: 'queue' | 'steer'
      readonly content: readonly SubagentPromptContentPart[]
    },
    context: SubagentPromptContext,
  ): Promise<SubagentPromptOutcome> {
    // Pre-dispatch preparation. Any failure here happens BEFORE prompt() is
    // called, so it is a KNOWN non-dispatch (never indeterminate). The request
    // identity is minted here too: it is an argument evaluated before the call,
    // so a mint failure must not be mistaken for an ambiguous delivery.
    let signal: AbortSignal
    let canonical: SubagentPromptContentPart[]
    let requestId: string
    let timeZone: string
    try {
      signal = context.makeSignal()
      canonical = []
      for (const part of request.content) {
        if (part.type === 'text') {
          canonical.push({ type: 'text', text: await context.canonicalizeText?.(part.text) ?? part.text })
        } else {
          canonical.push(part)
        }
      }
      if (signal.aborted) return { kind: 'rejected', reason: { kind: 'cancelled' } }
      // SB-3: the viewer route admits only a depth-1 interactive direct child,
      // so child+parent is the complete reachable chain; both must be current
      // before the official Client prompt dispatch.
      const childArchive = this.archiveEligibility(request.childSessionId)
      const parentArchive = this.archiveEligibility(request.parentSessionId)
      const blockingArchive = childArchive !== 'current' ? childArchive : parentArchive
      if (blockingArchive !== 'current') {
        return { kind: 'rejected', reason: { kind: 'archived', reason: blockingArchive } }
      }
      // The Client-local request zone is sampled ONCE here: after the async
      // canonicalization and the cancellation check, immediately before the
      // dispatch. A throw is still a known non-dispatch (never indeterminate).
      timeZone = context.clientTimeZone()
      // The identity is minted BEFORE the call and persisted on the accepted
      // message; only a NEW human submit mints another.
      requestId = randomUUID()
    } catch (error) {
      return { kind: 'rejected', reason: { kind: 'error', message: remoteFailureMessage(error) } }
    }
    // Dispatch. The generated Remote resolves to `RemoteResult` (carrier
    // failures are in the error branch); a rejection is an assembly/programming
    // defect and must propagate, never become an ambiguous delivery.
    const result = await this.subagents.prompt(
      {
        requestId,
        childSessionId: request.childSessionId,
        delivery: request.delivery,
        content: canonical,
        clientTimeZone: timeZone,
      },
      signal,
    )
    if (result.ok) return { kind: 'ok', messageId: result.value.messageId }
    return promptOutcomeOf(result.error)
  }

  async interrupt(request: SubagentInterruptRequest): Promise<SubagentInterruptOutcome> {
    // No defensive catch: the generated Remote resolves to `RemoteResult`.
    // The rc.2 official face interrupts the exact child; the Host authorizes
    // the caller for that target, so no parent parameter is fabricated here.
    const result = await this.subagents.interruptByUser(request.childSessionId)
    if (result.ok) return { kind: 'committed' }
    return classifyInterruptFailure(result.error)
  }
}
