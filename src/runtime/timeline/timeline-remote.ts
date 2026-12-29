/**
 * Remote Timeline port: authoritative `session.projections` reads with the
 * strict sequenced gate, face invalidation borrowing, and official
 * `createTaskRequester` execution over writer-delegated Session references.
 * @module @xmoon76/dsh-pi-tui/runtime/timeline/timeline-remote
 */

import type { ISessions, SessionBinding, SessionFace, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PreparedPrompt } from '../prepared-prompt.ts'
import { safeErrorMessage } from '../process/errors.ts'
import type { SessionWriter } from '../session-writer-port.ts'
import { isRemoteCancellation } from '../remote/write-failure.ts'
import type { RemoteConnectionGenerationSource } from '../remote/session-reader-remote.ts'
import type { RemoteResultLike } from '../remote/session-writer-remote.ts'
import type {
  TimelineActionExecutionContext,
  TimelineActionResult,
  TimelineHeadlessModule,
  TimelinePort,
  TimelineSettingsConfig,
  TimelineTaskActionInput,
  TimelineTaskRequester,
} from './port.ts'
import type { TimelineReadOutcome } from '../../domain/timeline/types.ts'

/** Narrow generic logical RPC face consumed by the action fence. */
export interface TimelineRpcSource {
  call(
    channel: string,
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details?: object } }
  >
}

/** The official `remote.session` face this adapter reads. */
export interface TimelineSessionRemotes {
  readonly session: {
    projections(
      request: { readonly sessionId: string },
      signal?: AbortSignal,
    ): Promise<RemoteResultLike<unknown>>
  }
}

/** Construction inputs for the Remote Timeline port. */
export interface RemoteTimelinePortOptions {
  readonly sessions: Pick<ISessions, 'using' | 'binding'>
  readonly remote: TimelineSessionRemotes
  readonly connection: {
    readonly generation: RemoteConnectionGenerationSource
    readonly rpc?: TimelineRpcSource
  }
  readonly sessionWriter: SessionWriter
  readonly settings: TimelineSettingsConfig
  readonly loadHeadless: () => Promise<TimelineHeadlessModule>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessageOf(error: unknown): string {
  if (isRecord(error) && typeof error.message === 'string') return error.message
  return safeErrorMessage(error)
}

/** The Remote Timeline semantic port over the ONE shared Client runtime source. */
export class RemoteTimelinePort implements TimelinePort {
  private readonly sessions: Pick<ISessions, 'using' | 'binding'>
  private readonly remote: TimelineSessionRemotes
  private readonly generation: RemoteConnectionGenerationSource
  private readonly rpcSeat: TimelineRpcSource | undefined
  private readonly sessionWriter: SessionWriter
  readonly settings: TimelineSettingsConfig
  private readonly loadHeadless: () => Promise<TimelineHeadlessModule>
  private disposed = false

  constructor(options: RemoteTimelinePortOptions) {
    this.sessions = options.sessions
    this.remote = options.remote
    this.generation = options.connection.generation
    this.rpcSeat = options.connection.rpc
    this.sessionWriter = options.sessionWriter
    this.settings = options.settings
    this.loadHeadless = options.loadHeadless
  }

  available(): boolean {
    return this.settings.read().available
  }

  hasFaceSnapshot(sessionId: string): boolean {
    const binding = this.sessions.binding(sessionId as never)
    if (binding === undefined) return false
    return binding.session.projections.faceOf('timeline').getSnapshot() !== undefined
  }

  subscribeFaceInvalidation(sessionId: string, listener: () => void): (() => void) | undefined {
    if (this.disposed) return undefined
    const binding = this.sessions.binding(sessionId as never)
    if (binding === undefined) return undefined
    return binding.session.projections.faceOf('timeline').subscribe(listener)
  }

  async readFreshView(sessionId: string, signal: AbortSignal): Promise<TimelineReadOutcome> {
    if (this.disposed || signal.aborted) return { kind: 'cancelled' }
    let result: RemoteResultLike<unknown>
    try {
      result = await this.remote.session.projections({ sessionId }, signal)
    } catch (error) {
      if (signal.aborted || isRemoteCancellation(error)) return { kind: 'cancelled' }
      return { kind: 'rpc-error', message: safeErrorMessage(error) }
    }
    if (this.disposed || signal.aborted) return { kind: 'cancelled' }
    if (!result.ok) return { kind: 'rpc-error', message: errorMessageOf(result.error) }
    const value = result.value
    // D4: only a sequenced projection snapshot carries the current Timeline
    // view. Null and migration-required cache hints are never parsed as one.
    if (!isRecord(value) || value.kind !== 'sequenced' || !isRecord(value.values)) {
      return {
        kind: 'unavailable',
        reason: isRecord(value) && value.kind === 'migration-required' ? 'migration-required' : 'not-sequenced',
      }
    }
    const values = value.values
    if (!Object.prototype.hasOwnProperty.call(values, 'timeline') || values.timeline === undefined) {
      return { kind: 'absent' }
    }
    let headless: TimelineHeadlessModule
    try {
      headless = await this.loadHeadless()
    } catch (error) {
      return { kind: 'rpc-error', message: safeErrorMessage(error) }
    }
    const parsed = headless.viewSchema.safeParse(values.timeline)
    if (!parsed.success) return { kind: 'schema-error', message: errorMessageOf(parsed.error) }
    return { kind: 'ready', view: parsed.data }
  }

  async executeAction(
    context: TimelineActionExecutionContext,
    action: TimelineTaskActionInput,
  ): Promise<TimelineActionResult> {
    context.assertCurrent()
    if (this.rpcSeat === undefined) {
      throw new Error('Timeline is unavailable for the current session.')
    }
    if (this.disposed) throw new Error('Timeline is unavailable for the current session.')
    const rawRpc = this.rpcSeat
    const rawSessions = this.sessions
    const capturedGeneration = this.generation.getSnapshot()
    const headless = await this.loadHeadless()
    const t = headless.createTimelineTranslator()
    let promptDeliveryFailed = false
    let requester: TimelineTaskRequester | undefined

    const assertActionCurrent = (): void => {
      if (this.disposed) throw new Error('Timeline is unavailable for the current session.')
      if (!Object.is(this.generation.getSnapshot(), capturedGeneration)) {
        throw new Error('Timeline is unavailable for the current session.')
      }
    }

    const fencedConnection = {
      rpc: {
        call: async (channel: string, method: string, payload: unknown, signal?: AbortSignal) => {
          assertActionCurrent()
          const deliveryReceipt = isRecord(payload) && payload.action === 'delivery'
          if (!deliveryReceipt) context.assertCurrent()
          return await rawRpc.call(channel, method, payload, signal)
        },
      },
    }

    const delegatedSessions: Pick<ISessions, 'using'> = {
      using: async <T,>(
        targetId: Parameters<ISessions['using']>[0],
        options: Parameters<ISessions['using']>[1],
        operation: (reference: SessionReference) => T | Promise<T>,
      ): Promise<T> => {
        if (String(targetId) !== context.sessionId) {
          throw new Error('Timeline action session mismatch')
        }
        context.assertCurrent()
        return await rawSessions.using(targetId, options, async (realRef) => {
          const realBinding = await realRef.ready
          context.assertCurrent()
          assertActionCurrent()
          const realSession = realBinding.session
          const delegatedPrompt: SessionFace['prompt'] = async (content, mode, signal) => {
            if (signal?.aborted) {
              promptDeliveryFailed = true
              throw new Error('Request cancelled')
            }
            context.assertCurrent()
            assertActionCurrent()
            const textParts = content
              .filter((part): part is { readonly type: 'text'; readonly text: string } =>
                part.type === 'text' && typeof part.text === 'string')
              .map(part => ({ type: 'text' as const, text: part.text }))
            const prepared: PreparedPrompt = {
              sessionId: context.sessionId,
              text: textParts.map(part => part.text).join(''),
              segments: textParts,
            }
            // Routes through the real RemoteSessionWriter. Deliberately omits
            // onAccepted so the user's composer draft is never cleared.
            const outcome = await this.sessionWriter.prompt(
              context.sessionId,
              prepared,
              mode,
              signal === undefined ? undefined : { signal },
            )
            if (outcome.kind === 'committed') {
              return { ok: true, value: { accepted: true } }
            }
            promptDeliveryFailed = true
            const reason = outcome.kind === 'rejected' || outcome.kind === 'indeterminate'
              ? outcome.error.message
              : outcome.kind === 'unsupported'
                ? outcome.reason
                : 'Request cancelled'
            // Throwing on non-committed avoids fabricating a RemoteFailure;
            // createTaskRequester's own catch maps it to unknown delivery.
            throw new Error(reason)
          }
          const boundDelegatedSession = new Proxy(realSession, {
            get(target, prop) {
              if (prop === 'prompt') return delegatedPrompt
              const value: unknown = Reflect.get(target, prop, target)
              return typeof value === 'function'
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value
            },
          }) as SessionFace
          const delegatedBinding: SessionBinding = { ...realBinding, session: boundDelegatedSession }
          const delegatedRef: SessionReference = {
            sessionId: realRef.sessionId,
            binding: delegatedBinding,
            ready: Promise.resolve(delegatedBinding),
            release: () => { realRef.release() },
            [Symbol.dispose]: () => { realRef.release() },
          }
          return await operation(delegatedRef)
        })
      },
    }

    try {
      requester = headless.createTaskRequester(delegatedSessions, fencedConnection, t)
      context.setActiveRequester(requester)
      switch (action.kind) {
        case 'send':
          await requester.send(context.sessionId, {
            action: action.action,
            tree: action.tree,
            ...(action.task === undefined ? {} : { task: action.task }),
          })
          return { kind: 'send', promptDeliveryFailed }
        case 'priority':
          await requester.setPriority(context.sessionId, {
            tree: action.tree,
            task: action.task,
            priority: action.priority,
          })
          return { kind: 'priority' }
        case 'annotate': {
          const result = await requester.annotate(context.sessionId, {
            id: action.id,
            target: action.target,
            text: action.text,
          })
          return { kind: 'annotate', notified: result.notified, promptDeliveryFailed }
        }
        default:
          throw new Error('Unsupported Timeline action')
      }
    } finally {
      context.setActiveRequester(undefined)
      if (requester !== undefined) await requester.close()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
  }
}
