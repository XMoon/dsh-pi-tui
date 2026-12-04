/**
 * Remote selected-Session title write (SB-4B).
 *
 * Non-current: exactly ONE official `tuiOperation` reference, `ready`, exact
 * opened binding, one `binding.session.rename`, and `finally release()` of
 * that reference only. Current: a single-operation pin of the EXISTING
 * retained binding; it never cold-materializes a lost current binding.
 * Host activation of a cold target is the official accepted behavior.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/selected-session-title-remote
 */

import type {
  SelectedSessionTitleAdmission,
  SelectedSessionTitleAdmissionRequest,
  SelectedSessionTitleAuthority,
  SelectedSessionTitleFormat,
  SelectedSessionTitleOutcome,
  SelectedSessionTitlePort,
  SelectedSessionTitleRequest,
} from '../selected-session-title-port.ts'
import { SESSION_WRITER_HELD_GUIDANCE } from './write-failure.ts'
import { pinExistingGeneration } from './session-reference.ts'

interface RemoteTitleResult {
  readonly ok: boolean
  readonly value?: { readonly title: string; readonly seq: number }
  readonly error?: { readonly code?: string; readonly message?: string }
}

interface RemoteTitleBindingLike {
  readonly session: {
    getSnapshot(): { readonly openState?: string }
    rename(title: string): Promise<RemoteTitleResult>
    readonly projections?: {
      seqOf(key: string): number | undefined
      get(key: string): unknown
    }
  }
}

interface RemoteTitleReferenceLike {
  readonly sessionId: string
  readonly binding: RemoteTitleBindingLike
  readonly ready: Promise<unknown>
  release(): void
}

interface RemoteTitleSessionsLike {
  readonly retain: (
    target: string,
    options: { readonly source: 'tuiOperation'; readonly signal?: AbortSignal },
  ) => RemoteTitleReferenceLike
  binding(id: string): RemoteTitleBindingLike | undefined
  readonly list: {
    getSnapshot(): {
      readonly byId: Readonly<Record<string, { readonly formatStatus?: string }>>
    }
  }
}

interface RemoteTitleGenerationLike {
  getSnapshot(): unknown
}

export interface RemoteSelectedSessionTitleDeps {
  readonly sessions: RemoteTitleSessionsLike
  readonly generation: RemoteTitleGenerationLike
  readonly archiveEligibility: (sessionId: string) => 'current' | 'archived' | 'unknown'
}

function isPreWriteRefusal(error: { readonly code?: string } | undefined): boolean {
  return error?.code === 'session/title-invalid'
    || error?.code === 'session/writer-held'
    || error?.code === 'session/not-found'
}

function sameGeneration(left: unknown, right: unknown): boolean {
  return Object.is(left, right)
}

interface RemoteAuthority extends SelectedSessionTitleAuthority {
  readonly kind: 'current' | 'non-current'
  readonly generation: unknown
  readonly binding: RemoteTitleBindingLike | undefined
  readonly formatStatus: SelectedSessionTitleFormat | undefined
}

function remoteAuthorityOf(
  authority: SelectedSessionTitleAuthority,
  sessionId: string,
  kind: 'current' | 'non-current',
): RemoteAuthority | undefined {
  if (authority.sessionId !== sessionId || authority.kind !== kind) return undefined
  const candidate = authority as Partial<RemoteAuthority>
  if (!Object.prototype.hasOwnProperty.call(candidate, 'generation')) return undefined
  if (!Object.prototype.hasOwnProperty.call(candidate, 'binding')) return undefined
  return candidate as RemoteAuthority
}

function remoteAuthority(
  kind: 'current' | 'non-current',
  sessionId: string,
  generation: unknown,
  binding: RemoteTitleBindingLike | undefined,
  formatStatus: SelectedSessionTitleFormat | undefined,
): RemoteAuthority {
  return { kind, sessionId, generation, binding, formatStatus }
}

export class RemoteSelectedSessionTitle implements SelectedSessionTitlePort {
  private readonly deps: RemoteSelectedSessionTitleDeps

  constructor(deps: RemoteSelectedSessionTitleDeps) {
    this.deps = deps
  }

  admitCurrent(sessionId: string): SelectedSessionTitleAdmission {
    const generation = this.deps.generation.getSnapshot()
    const binding = this.deps.sessions.binding(sessionId)
    if (binding === undefined) {
      return { kind: 'unavailable', message: 'the current Session has no retained binding' }
    }
    if (binding.session.getSnapshot().openState !== 'open') {
      return { kind: 'unavailable', message: 'the current Session history is not open' }
    }
    if (this.deps.archiveEligibility(sessionId) !== 'current') {
      return { kind: 'unavailable', message: 'Session archive state is unavailable' }
    }
    return { kind: 'editable', authority: remoteAuthority('current', sessionId, generation, binding, 'current') }
  }

  admitNonCurrent(request: SelectedSessionTitleAdmissionRequest): SelectedSessionTitleAdmission {
    const format = this.deps.sessions.list.getSnapshot().byId[request.sessionId]?.formatStatus
    const formatStatus: SelectedSessionTitleFormat | undefined = format === 'current' || format === 'migration-required'
      ? format
      : undefined
    if (formatStatus === 'migration-required') {
      return { kind: 'unavailable', message: 'Open this session to complete migration before renaming' }
    }
    if (this.deps.archiveEligibility(request.sessionId) !== 'current') {
      return { kind: 'unavailable', message: 'Session archive state is unavailable' }
    }
    const existing = this.deps.sessions.binding(request.sessionId)
    const existingOpen = existing?.session.getSnapshot().openState === 'open'
    if (formatStatus === undefined && !existingOpen) {
      return { kind: 'unavailable', message: 'Session format state is unknown' }
    }
    return {
      kind: 'editable',
      authority: remoteAuthority('non-current', request.sessionId, this.deps.generation.getSnapshot(), existing, formatStatus),
    }
  }

  async renameCurrent(
    sessionId: string,
    title: string,
    authority: SelectedSessionTitleAuthority,
    canDispatch?: () => boolean,
    expectedTitle?: string | null,
  ): Promise<SelectedSessionTitleOutcome> {
    const original = remoteAuthorityOf(authority, sessionId, 'current')
    if (original === undefined) return { kind: 'stale' }
    const generationBefore = this.deps.generation.getSnapshot()
    const currentBinding = this.deps.sessions.binding(sessionId)
    if (currentBinding === undefined || currentBinding !== original.binding) return { kind: 'stale' }
    if (!sameGeneration(generationBefore, original.generation)) return { kind: 'stale' }
    const pinned = pinExistingGeneration(this.deps.sessions, sessionId)
    if (pinned === undefined) return { kind: 'unavailable', message: 'the current Session has no retained binding' }
    if (pinned.binding !== original.binding) {
      pinned.release()
      return { kind: 'stale' }
    }
    let outcome: SelectedSessionTitleOutcome | undefined
    let cleanupError: unknown
    try {
      const binding = pinned.binding as unknown as RemoteTitleBindingLike
      if (this.deps.sessions.binding(sessionId) !== original.binding) {
        outcome = { kind: 'stale' }
      } else if (binding.session.getSnapshot().openState !== 'open') {
        outcome = { kind: 'unavailable', message: 'the current Session history is not open' }
      } else if (this.deps.archiveEligibility(sessionId) !== 'current') {
        outcome = { kind: 'stale' }
      } else if (!sameGeneration(original.generation, this.deps.generation.getSnapshot())) {
        outcome = { kind: 'stale' }
      } else if (canDispatch !== undefined && !canDispatch()) {
        outcome = { kind: 'stale' }
      } else if (expectedTitle !== undefined && !this.matchesExactTitle(binding, expectedTitle)) {
        outcome = { kind: 'stale' }
      } else {
        outcome = await this.renameBinding(binding, title)
      }
    } finally {
      try {
        pinned.release()
      } catch (error) {
        cleanupError = error
      }
    }
    return this.withCleanupIssue(outcome, cleanupError)
  }

  async renameNonCurrent(
    request: SelectedSessionTitleRequest,
    authority: SelectedSessionTitleAuthority,
  ): Promise<SelectedSessionTitleOutcome> {
    const aborted = (): boolean => request.signal?.aborted === true
    if (aborted()) return { kind: 'stale' }
    const original = remoteAuthorityOf(authority, request.sessionId, 'non-current')
    if (original === undefined) return { kind: 'stale' }
    const formatBefore = this.deps.sessions.list.getSnapshot().byId[request.sessionId]?.formatStatus
    if (formatBefore === 'migration-required') {
      return { kind: 'refused', code: 'session/migration-required', message: 'Open this session to complete migration before renaming' }
    }
    if (this.deps.archiveEligibility(request.sessionId) !== 'current') return { kind: 'stale' }
    // A missing format fact may not be read as current. An already-retained
    // exact binding with an open history is the live proof; a cold target
    // without that proof must not be implicitly retained/opened.
    const existing = this.deps.sessions.binding(request.sessionId)
    const existingOpen = existing?.session.getSnapshot().openState === 'open'
    if (formatBefore === undefined && !existingOpen) {
      return { kind: 'unavailable', message: 'Session format state is unknown' }
    }
    if (!sameGeneration(original.generation, this.deps.generation.getSnapshot())) return { kind: 'stale' }
    // Re-prove the ORIGINAL bound-or-cold witness at the Save cut. A cold
    // admission (no binding) must not adopt a binding that appeared between
    // admission and retain; only this operation's own retain may create one.
    if (original.binding !== undefined) {
      if (existing !== original.binding) return { kind: 'stale' }
    } else if (existing !== undefined) {
      return { kind: 'stale' }
    }
    const capturedGeneration = this.deps.generation.getSnapshot()
    let reference: RemoteTitleReferenceLike
    try {
      reference = this.deps.sessions.retain(request.sessionId, {
        source: 'tuiOperation',
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
    } catch (error) {
      if (aborted()) return { kind: 'stale' }
      return { kind: 'unavailable', message: `failed to retain the Session: ${String(error)}` }
    }
    let outcome: SelectedSessionTitleOutcome | undefined
    let cleanupError: unknown
    try {
      try {
        await reference.ready
      } catch (error) {
        outcome = aborted()
          ? { kind: 'stale' }
          : { kind: 'unavailable', message: `failed to open the Session history: ${String(error)}` }
      }
      if (outcome === undefined) {
        const binding = reference.binding
        if (original.binding !== undefined && binding !== original.binding) {
          outcome = { kind: 'stale' }
        } else if (this.deps.sessions.binding(request.sessionId) !== binding) {
          outcome = { kind: 'stale' }
        } else if (binding.session.getSnapshot().openState !== 'open') {
          outcome = { kind: 'unavailable', message: 'the Session history did not open' }
        } else if (!sameGeneration(original.generation, this.deps.generation.getSnapshot())) {
          outcome = { kind: 'stale' }
        } else if (this.deps.archiveEligibility(request.sessionId) !== 'current') {
          outcome = { kind: 'stale' }
        } else if (aborted()) {
          outcome = { kind: 'stale' }
        } else if (request.canDispatch !== undefined && !request.canDispatch()) {
          outcome = { kind: 'stale' }
        } else if (request.expectedTitle !== undefined && !this.matchesExactTitle(binding, request.expectedTitle)) {
          outcome = { kind: 'stale' }
        } else {
          const formatAtDispatch = this.deps.sessions.list.getSnapshot().byId[request.sessionId]?.formatStatus
          if (formatAtDispatch === 'migration-required') {
            outcome = { kind: 'refused', code: 'session/migration-required', message: 'Open this session to complete migration before renaming' }
          } else {
            outcome = await this.renameBinding(binding, request.title)
          }
        }
      }
    } finally {
      try {
        reference.release()
      } catch (error) {
        cleanupError = error
      }
    }
    return this.withCleanupIssue(outcome, cleanupError)
  }

  private matchesExactTitle(binding: RemoteTitleBindingLike, expected: string | null): boolean {
    const projections = binding.session.projections
    if (projections === undefined || projections.seqOf('title') === undefined) return false
    const title = projections.get('title')
    return (title === null || typeof title === 'string') && Object.is(title, expected)
  }

  private withCleanupIssue(
    outcome: SelectedSessionTitleOutcome | undefined,
    cleanupError: unknown,
  ): SelectedSessionTitleOutcome {
    if (outcome === undefined) {
      return { kind: 'indeterminate', message: 'the selected title operation did not settle' }
    }
    if (cleanupError !== undefined && outcome.kind === 'committed') {
      return {
        kind: 'committed-with-cleanup-issue',
        title: outcome.title,
        seq: outcome.seq,
        message: `title was committed, but releasing its reference failed: ${String(cleanupError)}`,
        cleanupIssue: String(cleanupError),
      }
    }
    if (cleanupError !== undefined) return { ...outcome, cleanupIssue: String(cleanupError) }
    return outcome
  }

  private async renameBinding(binding: RemoteTitleBindingLike, title: string): Promise<SelectedSessionTitleOutcome> {
    // DISPATCHED: the official binding receiver is called exactly once.
    let result: RemoteTitleResult
    try {
      result = await binding.session.rename(title)
    } catch (error) {
      return { kind: 'indeterminate', message: `title write failed after dispatch: ${String(error)}` }
    }
    if (result.ok === true) {
      const value = result.value
      if (value === undefined) {
        return { kind: 'indeterminate', message: 'the Host reported success without a title result' }
      }
      return { kind: 'committed', title: value.title, seq: value.seq }
    }
    if (isPreWriteRefusal(result.error)) {
      return {
        kind: 'refused',
        code: result.error?.code ?? 'session/title-invalid',
        message: result.error?.code === 'session/writer-held'
          ? SESSION_WRITER_HELD_GUIDANCE
          : result.error?.message ?? 'the Host refused the title',
      }
    }
    return {
      kind: 'indeterminate',
      message: `title outcome unknown: ${result.error?.code ?? 'unknown'}`,
    }
  }
}
