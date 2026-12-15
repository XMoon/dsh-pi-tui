/**
 * Read-only Remote implementation of the live Session command metadata read.
 *
 * The source face mirrors the pinned DSH generated Remote structurally. This
 * module has no Host runtime imports and never executes a command, loads a
 * skill body, creates a Session, or installs TUI state.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/surface-authority-remote
 */

import { safeErrorMessage } from '../process/errors.ts'
import type { SurfaceCommandSummary } from '../../domain/catalog/surface.ts'
import type {
  RemoteConnectionGeneration,
  RemoteConnectionGenerationSource,
  RemoteReadResult,
} from './session-reader-remote.ts'

/** Handler-free command metadata returned by the official command Remote. */
export interface RemoteCommandDescriptor {
  readonly definitionId?: string
  readonly name: string
  readonly description: string
  readonly input?: {
    readonly hint: string
    readonly attachments?: boolean
  }
}

/** The generated Remote commands namespace consumed by this adapter. */
export interface RemoteSurfaceAuthoritySource {
  readonly commands: {
    list(sessionId: string): Promise<RemoteReadResult<readonly RemoteCommandDescriptor[]>>
  }
}

const MAX_REMOTE_ERROR_TEXT = 512

function boundedText(value: string): string {
  return value.length <= MAX_REMOTE_ERROR_TEXT
    ? value
    : `${value.slice(0, MAX_REMOTE_ERROR_TEXT - 1)}…`
}

function remoteFailureText(error: unknown): string {
  try {
    if (typeof error === 'object' && error !== null) {
      const record = error as { readonly code?: unknown; readonly message?: unknown }
      if (typeof record.code === 'string' && typeof record.message === 'string') {
        return boundedText(`${record.code}: ${record.message}`)
      }
      if (typeof record.message === 'string') return boundedText(record.message)
    }
  } catch {
    // Fall through to the total error formatter.
  }
  return boundedText(safeErrorMessage(error))
}

class RemoteSurfaceAuthorityReadError extends Error {
  constructor(operation: string, error: unknown) {
    super(`${operation} failed: ${remoteFailureText(error)}`)
    this.name = 'RemoteSurfaceAuthorityReadError'
  }
}

function remoteReadError(operation: string, error: unknown): Error {
  return error instanceof RemoteSurfaceAuthorityReadError
    ? error
    : new RemoteSurfaceAuthorityReadError(operation, error)
}

function unwrapRemote<T>(operation: string, result: RemoteReadResult<T>): T {
  if (!result.ok) throw remoteReadError(operation, result.error)
  return result.value
}

function commandSummaryOf(descriptor: RemoteCommandDescriptor): SurfaceCommandSummary {
  return Object.freeze({
    ...(descriptor.definitionId === undefined ? {} : { definitionId: descriptor.definitionId }),
    name: descriptor.name,
    description: descriptor.description,
    ...(descriptor.input === undefined
      ? {}
      : {
          input: Object.freeze({
            hint: descriptor.input.hint,
            ...(descriptor.input.attachments === true ? { attachments: true } : {}),
          }),
        }),
  })
}

function generationMatches(
  generation: RemoteConnectionGenerationSource,
  captured: RemoteConnectionGeneration,
): boolean {
  return Object.is(captured, generation.getSnapshot())
}

/** The structural binding face the authority read pins (the same
 *  per-operation binding fence the presentation reader uses: a same-id
 *  release/re-retain must not hand a settled read to a replacement). */
interface RemoteAuthorityBindingSource {
  binding(id: string): { readonly session: unknown } | undefined
}

function pinExistingBinding(
  sessions: RemoteAuthorityBindingSource,
  sessionId: string,
): { readonly binding: { readonly session: unknown } } | undefined {
  const binding = sessions.binding(sessionId)
  return binding === undefined ? undefined : { binding }
}

/** Read command metadata authority for one current Connection generation. */
export class RemoteSurfaceAuthorityReader {
  private readonly source: RemoteSurfaceAuthoritySource
  private readonly generation: RemoteConnectionGenerationSource
  private readonly bindings: RemoteAuthorityBindingSource | undefined

  constructor(
    source: RemoteSurfaceAuthoritySource,
    generation: RemoteConnectionGenerationSource,
    bindings?: RemoteAuthorityBindingSource,
  ) {
    this.source = source
    this.generation = generation
    this.bindings = bindings
  }

  /**
   * Read ONLY the Host command catalog metadata for one current Connection
   * generation (M3-4 PR4 §2.2): the coordinator maps the command provider
   * through this reader and the skill provider through
   * \`SkillCatalogCapability\`, so one failing provider cannot zero the
   * other. Metadata-only and generation-fenced; \`undefined\` = superseded.
   */
  async readCommands(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly SurfaceCommandSummary[] | undefined> {
    signal?.throwIfAborted()
    const capturedGeneration = this.generation.getSnapshot()
    if (capturedGeneration === undefined) return undefined
    // §16 binding fence: pin the EXACT binding for the whole round-trip so a
    // same-id release/re-retain cannot hand the settled read to a
    // replacement (the generation check alone misses a binding-only
    // rollover within one generation).
    const pinned = this.bindings === undefined ? undefined : pinExistingBinding(this.bindings, sessionId)
    if (this.bindings !== undefined && pinned === undefined) return undefined
    const requestSignal = signal ?? new AbortController().signal
    let descriptors: readonly RemoteCommandDescriptor[]
    try {
      descriptors = unwrapRemote('commands/list', await this.source.commands.list(sessionId))
      requestSignal.throwIfAborted()
    } catch (error) {
      requestSignal.throwIfAborted()
      if (!this.stillCurrent(capturedGeneration, sessionId, pinned)) return undefined
      throw error
    }
    if (!this.stillCurrent(capturedGeneration, sessionId, pinned)) return undefined
    return Object.freeze(descriptors.map(commandSummaryOf))
  }

  /** The combined §2.2/§16 fence: the Connection generation AND (when a
   *  binding source is provided) the exact binding object must both still
   *  be live for the settled read to belong to this operation. */
  private stillCurrent(
    capturedGeneration: RemoteConnectionGeneration,
    sessionId: string,
    pinned: { readonly binding: { readonly session: unknown } } | undefined,
  ): boolean {
    if (!generationMatches(this.generation, capturedGeneration)) return false
    if (this.bindings !== undefined && pinned !== undefined
      && this.bindings.binding(sessionId) !== pinned.binding) return false
    return true
  }
}
