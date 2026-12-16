/**
 * Experimental Remote implementation of the semantic ModelCatalog port (D2.3).
 *
 * Reads map to the official Host-generation `models.catalog()` one-shot
 * directory (default + routable providers + grouped models + isolated provider
 * failures) and the Session binding's `modelSelection` projection. Writes map
 * to the official `session.selectModel`; the Host owns provider/model
 * validation, reasoning-effort normalization, the durable Session-local commit
 * and the best-effort global-default save.
 *
 * Rules (D2.3 plan §9.1):
 * - no Host imports, no Direct model owner, no custom reasoning normalization;
 * - the Session write has NO second global-default write from the TUI (the
 *   official `session.selectModel` already performs the Host's best-effort save);
 * - the SESSIONLESS default write goes through the ONE private, Owner-only
 *   `piTuiDefaultModel/saveSelection` service, which delegates to the official
 *   `agentDefaultModel.saveSelection`; it is the only expression of a
 *   sessionless `/model Save default`;
 * - no blind retry; a captured Connection generation fences the binding;
 * - the Host return supplies the normalized accepted selection and the durable
 *   projection remains display authority.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/model-remote
 */

import type {
  ModelCatalog,
  ModelDirectoryBadgeDto,
  ModelDirectoryDto,
  ModelDirectoryTaskScheduler,
  ModelDirectoryFailureDto,
  ModelDirectoryGroupDto,
  ModelDirectoryModelDto,
  ModelDiscoveryRequest,
  ModelInfoSummary,
  ModelSelectionDto,
  ProviderDirectoryEntry,
} from '../catalog-port.ts'
import { GATEWAY_PRE_INVOCATION_CODES, type OperationResult, type WriteOutcome } from '../write-outcome.ts'
import { GenerationCache } from './generation-cache.ts'
import { cancellationError } from '../process/tasks.ts'
import { SupersededReadError } from '../read-error.ts'
import type { RemoteConnectionGenerationSource } from './session-reader-remote.ts'
import { remoteRejected, remoteNotDispatched, remoteFailureCode, remoteFailureMessage, copyFailureDetails, settledWriteMessage, type RemoteWriteFailure } from './write-failure.ts'
import type { RemoteResultLike } from './session-writer-remote.ts'
import { normalizeModelSelection } from '../../domain/session/model-selection.ts'
import type {
  PiTuiDefaultModelNamespace,
  PiTuiDefaultModelSaveRefusal,
  PiTuiDefaultModelSaveResult,
  PiTuiDefaultModelSelection,
} from './pi-tui-default-model-contract.ts'

/** The official generated `session` Remote read/write face the catalog needs. */
export interface RemoteModelRemotes {
  selectModel(request: {
    readonly sessionId: string
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }): Promise<RemoteResultLike<{ readonly selected: ModelSelectionDto }>>
  /** The official Host-authoritative Session list (WS-2): the fail-closed read
   *  for a historical Session's persisted header cwd. */
  list(
    request: { readonly cursor?: string },
    signal?: AbortSignal,
  ): Promise<RemoteResultLike<{
    readonly items: readonly { readonly sessionId: string; readonly cwd?: string }[]
  }>>
}

/** The wire catalog before badge normalization: the official badge text is a
 *  LocalizedText (a literal or a locale map), normalized to a string DTO here. */
export type RemoteModelDirectoryValue = Omit<ModelDirectoryDto, 'groups'> & {
  readonly groups: readonly (Omit<ModelDirectoryGroupDto, 'models'> & {
    readonly models: readonly (Omit<ModelDirectoryModelDto, 'badge'> & { readonly badge?: unknown })[]
  })[]
}

/** The generated global model directory namespace. */
export interface RemoteModelsRemotes {
  catalog(): Promise<RemoteResultLike<RemoteModelDirectoryValue>>
}

/** The five global Host events that can change the effective model directory
 *  or its reasoning metadata. They carry no reusable payload. */
export type RemoteModelDirectoryEvent =
  | 'llm/adapters-updated'
  | 'llm/models-updated'
  | 'settings/document-updated'
  | 'credentials/record-updated'
  | 'credentials/reference-updated'

/** The ONE method-bound Client `$on` seat used for those events. */
export interface RemoteModelDirectoryEvents {
  $on(event: RemoteModelDirectoryEvent, listener: () => void): () => void
}

/** The official generated `llm` Remote namespace the wizard probe needs
 *  (`llm/discoverModels(settingsNs, request, signal)`; `llm.listModels` is a
 *  Host method with no public Remote — the grouped directory above is the
 *  only selectable catalog). */
export interface RemoteLlmRemotes {
  discoverModels(
    settingsNs: string,
    request: ModelDiscoveryRequest,
    signal?: AbortSignal,
  ): Promise<RemoteResultLike<readonly { readonly id: string; readonly name?: string }[]>>
}

/** The TUI add-provider wizard's settings family (the Direct adapter probes
 *  the same namespace; the wizard's provider profiles live under it). */
const WIZARD_SETTINGS_NS = 'llm-pi-ai'

/** The official Client Session projection face subset used by the read. */
export interface RemoteModelProjectionFace {
  getSnapshot(): unknown
}

/** The official Client Session binding subset consumed by this adapter. */
export interface RemoteModelBinding {
  readonly session: {
    readonly projections: {
      faceOf(key: string): RemoteModelProjectionFace
    }
  }
}

/** The official `ClientSessions` identity face. */
export interface RemoteModelSessionsSource {
  binding(sessionId: string): RemoteModelBinding | undefined
}

function generationChanged(generation: RemoteConnectionGenerationSource, captured: unknown): boolean {
  return !Object.is(captured, generation.getSnapshot())
}

/** Detach an official selection into the semantic DTO (never the Host object). */
function copySelection(value: unknown): ModelSelectionDto | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { readonly provider?: unknown; readonly model?: unknown; readonly reasoningEffort?: unknown }
  // Untrusted success payloads must MATCH the normalized shape, not be coerced:
  // an empty provider/model or a present-but-non-string effort is unusable
  // (never a fabricated committed selection).
  if (typeof record.provider !== 'string' || record.provider === '') return undefined
  if (typeof record.model !== 'string' || record.model === '') return undefined
  // Any PRESENT effort must be a non-empty string: `null` (or any other
  // non-string) is unusable, never silently equivalent to "absent".
  if (record.reasoningEffort !== undefined
    && (typeof record.reasoningEffort !== 'string' || record.reasoningEffort === '')) return undefined
  return {
    provider: record.provider,
    model: record.model,
    ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
  }
}

/** Normalize one official LlmModelBadge into the detached string-text DTO. */
function copyBadge(value: unknown): ModelDirectoryBadgeDto | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { tone, text } = value as { readonly tone?: unknown; readonly text?: unknown }
  if (tone !== 'neutral' && tone !== 'info' && tone !== 'success' && tone !== 'warning') return undefined
  const trim = (candidate: unknown): string | undefined => {
    if (typeof candidate !== 'string') return undefined
    const trimmed = candidate.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (typeof text === 'string') {
    const resolved = trim(text)
    return resolved === undefined ? undefined : { text: resolved, tone }
  }
  if (typeof text !== 'object' || text === null || Array.isArray(text)) return undefined
  const localized = text as Record<string, unknown>
  let resolved = trim(localized.en)
  if (resolved === undefined) {
    for (const candidate of Object.values(localized)) {
      resolved = trim(candidate)
      if (resolved !== undefined) break
    }
  }
  return resolved === undefined ? undefined : { text: resolved, tone }
}

/** Detach an official catalog value into the semantic directory DTO. */
function copyDirectory(value: RemoteModelDirectoryValue): ModelDirectoryDto {
  return {
    default: copySelection(value.default) ?? { provider: '', model: '' },
    routableProviders: [...value.routableProviders],
    groups: value.groups.map((group): ModelDirectoryGroupDto => ({
      id: group.id,
      name: group.name,
      models: group.models.map(model => {
        const badge = copyBadge(model.badge)
        return {
          id: model.id,
          name: model.name,
          ...model.description === undefined ? {} : { description: model.description },
          ...badge === undefined ? {} : { badge },
          ...model.reasoning === undefined ? {} : {
            reasoning: {
              efforts: model.reasoning.efforts.map(effort => ({
                id: effort.id,
                name: effort.name,
                ...effort.description === undefined ? {} : { description: effort.description },
              })),
              ...model.reasoning.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort },
            },
          },
        }
      }),
    })),
    failures: value.failures.map((failure): ModelDirectoryFailureDto => ({
      id: failure.id,
      name: failure.name,
      message: failure.message,
    })),
  }
}

/**
 * Operation-specific settlement for `session.selectModel`. Only an EXACT
 * refusal code that PROVES the selection never committed is `rejected`;
 * anything else stays `indeterminate`. The D2.2 broad refusal helper is
 * deliberately NOT used, and no namespace prefix is treated as proof: a
 * future post-commit `session/model-*` code must not be silently downgraded
 * to a rejection.
 *
 * This classifier is only ever invoked AFTER `session.selectModel` was
 * dispatched, so a cancellation code (`gateway/cancelled`, an AbortError) is
 * NOT a proven pre-commit cancellation — §0.2.4/§0.7.1 require
 * `indeterminate`. Pre-dispatch cancellation is `remoteNotDispatched()`.
 */
export function classifyRemoteModelFailure(error: unknown): RemoteWriteFailure {
  const code = remoteFailureCode(error)
  const details = copyFailureDetails(error)
  const proven = code !== undefined && (
    code === 'gateway/bad-request'
    || code === 'session/not-found'
    || code === 'session/agent-busy'
    // The Host resolves the Session Agent BEFORE selectModel runs, so a
    // writer held elsewhere is a proven pre-commit refusal (`session/writer-held`
    // carries `{ sessionId }`), never an indeterminate write.
    || code === 'session/writer-held'
    || code === 'session/model-unavailable'
    || GATEWAY_PRE_INVOCATION_CODES.has(code)
  )
  if (proven) {
    return {
      kind: 'rejected',
      error: {
        code: code as string,
        message: settledWriteMessage(code, error),
        ...details === undefined ? {} : { details },
      },
    }
  }
  return {
    kind: 'indeterminate',
    error: {
      code: code ?? 'session/model-indeterminate',
      message: remoteFailureMessage(error),
      ...details === undefined ? {} : { details },
    },
  }
}

/** User-facing message for one Host default-model refusal reason (the reason
 *  code stays machine-readable on the semantic error). */
const DEFAULT_MODEL_REFUSAL_MESSAGES: Readonly<Record<PiTuiDefaultModelSaveRefusal, string>> = {
  'owner-required': 'only the authenticated Owner peer may change the Host default model',
  'default-model-service-unavailable': 'the Host default-model service is not available',
  'profile-persistence-unavailable': 'this Host has no persisted profile to store the default model',
  'profile-entry-unavailable': 'the Host profile has no active agent-default-model entry to save into',
}

/**
 * Settlement for ONE dispatched `piTuiDefaultModel/saveSelection` failure.
 *
 * Only a PROVEN Gateway pre-invocation code (the Gateway refused BEFORE the Host
 * method ran) is a rejection. Every other dispatched failure — `gateway/internal`,
 * `gateway/cancelled`, `gateway/result-invalid`, a code-less HTTP drop — leaves
 * the commit state unproven and stays `indeterminate`. The generic D2.2
 * `isRemoteBusinessRefusalCode` is deliberately NOT used: no domain code on this
 * endpoint proves the official save did not run.
 */
export function classifyRemoteDefaultModelFailure(error: unknown): RemoteWriteFailure {
  const code = remoteFailureCode(error)
  const details = copyFailureDetails(error)
  if (code !== undefined && (code === 'gateway/bad-request' || GATEWAY_PRE_INVOCATION_CODES.has(code))) {
    return {
      kind: 'rejected',
      error: { code, message: settledWriteMessage(code, error), ...details === undefined ? {} : { details } },
    }
  }
  return {
    kind: 'indeterminate',
    error: {
      code: code ?? 'piTuiDefaultModel/indeterminate',
      message: remoteFailureMessage(error),
      ...details === undefined ? {} : { details },
    },
  }
}

type ProjectedSelection =
  | { readonly kind: 'selected'; readonly selection: ModelSelectionDto }
  | { readonly kind: 'empty' }
  | { readonly kind: 'unknown' }

/**
 * Classify an official `modelSelection` face value at the trust boundary.
 * The legally unconfigured Session is `{next:null,lastUsed:null}`; an absent
 * face or a malformed record is unknown, never an authorization to substitute
 * the global default. `next` already includes `lastUsed` in normal rc.5
 * producers; the `lastUsed` branch preserves older valid records.
 */
function projectedSelection(value: unknown): ProjectedSelection {
  if (typeof value !== 'object' || value === null) return { kind: 'unknown' }
  const record = value as { readonly next?: unknown; readonly lastUsed?: unknown }
  if (!('next' in record) || !('lastUsed' in record)) return { kind: 'unknown' }
  if (record.next === null) {
    if (record.lastUsed === null) return { kind: 'empty' }
    const lastUsed = copySelection(record.lastUsed)
    return lastUsed === undefined ? { kind: 'unknown' } : { kind: 'selected', selection: lastUsed }
  }
  const next = copySelection(record.next)
  return next === undefined ? { kind: 'unknown' } : { kind: 'selected', selection: next }
}

/** The five directory-invalidation events are deliberately one owner. */
const MODEL_DIRECTORY_EVENTS: readonly RemoteModelDirectoryEvent[] = [
  'llm/adapters-updated',
  'llm/models-updated',
  'settings/document-updated',
  'credentials/record-updated',
  'credentials/reference-updated',
]

/** The experimental Remote model catalog. */
export class RemoteModelCatalog implements ModelCatalog {
  private readonly session: RemoteModelRemotes
  private readonly models: RemoteModelsRemotes
  private readonly llm: RemoteLlmRemotes | undefined
  private readonly piTuiDefaultModel: PiTuiDefaultModelNamespace | undefined
  private readonly sessions: RemoteModelSessionsSource
  private readonly generation: RemoteConnectionGenerationSource
  private readonly events: RemoteModelDirectoryEvents | undefined
  /** The single Host-generation directory cache. Read publication, event
   *  invalidation and reconnect revocation all go through this owner. */
  private readonly directoryCache = new GenerationCache<ModelDirectoryDto>(copyDirectory)
  /** Whether the cached directory is a current authoritative value (not a
   *  last-known chooser snapshot or an unreadable/unknown default). */
  private directoryCurrent = false
  /** ONE in-flight physical modelCatalog read per Host generation. Explicit
   *  callers and the mounted observer share the current generation's read. */
  private readonly directoryFlights = new Map<unknown, {
    readonly generation: unknown
    readonly epoch: number
    readonly promise: Promise<ModelDirectoryDto>
  }>()
  /** Invalidating a read (event, local write or reconnect) ends its
   *  publication right; a burst during a read schedules ONE trailing read. */
  private directoryEpoch = 0
  private refreshScheduled: { readonly generation: unknown } | undefined
  private readonly directoryListeners = new Set<() => void>()
  private directoryScheduler: ModelDirectoryTaskScheduler | undefined
  private disposeDirectoryEvents: (() => void) | undefined
  private readonly disposeGenerationSubscription: () => void
  private projectionGeneration: unknown
  private disposed = false
  /** Exact mounted-display proof. Ordinary retained-Session readers do not
   *  depend on this UI-runner-owned hydration/refold acknowledgement. */
  private displayProof: {
    readonly sessionId: string
    readonly generation: unknown
    readonly binding: object
  } | undefined
  /** Owner token for overlapping same-generation selections (v2 §0.2.5).
   *  adapter-global is accepted ONLY under the current single-live-session TUI
   *  invariant; if one adapter later serves independently writable concurrent
   *  Session surfaces, key the ownership epoch by semantic subject/sessionId. */
  private writeEpoch = 0

  constructor(
    session: RemoteModelRemotes,
    models: RemoteModelsRemotes,
    sessions: RemoteModelSessionsSource,
    generation: RemoteConnectionGenerationSource,
    llm?: RemoteLlmRemotes,
    piTuiDefaultModel?: PiTuiDefaultModelNamespace,
    events?: RemoteModelDirectoryEvents,
  ) {
    this.session = session
    this.models = models
    this.sessions = sessions
    this.generation = generation
    this.llm = llm
    this.piTuiDefaultModel = piTuiDefaultModel
    this.events = events
    this.projectionGeneration = generation.getSnapshot()
    // The official Session domain is composed before this adapter, so its
    // generation listener clears the projection store before this callback.
    // This adapter-wide lifecycle proof serves ordinary retained-Session reads;
    // only directory invalidation/read coordination depends on mounted observers.
    this.disposeGenerationSubscription = generation.subscribe(() => {
      const current = generation.getSnapshot()
      if (Object.is(this.projectionGeneration, current)) return
      this.projectionGeneration = current
      this.displayProof = undefined
      if (this.directoryListeners.size > 0) this.invalidateDirectory()
    })
  }

  available(): boolean {
    return true
  }

  async loadDirectory(signal?: AbortSignal): Promise<ModelDirectoryDto> {
    const captured = this.generation.getSnapshot()
    if (captured === undefined) throw new Error('remote connection is not connected')
    signal?.throwIfAborted()
    const read = this.startDirectoryRead(captured)
    if (signal === undefined) return read
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(cancellationError('model catalog read aborted'))
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
    try {
      return await Promise.race([read, aborted])
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  /** Start or join the ONE physical directory read for this generation. */
  private startDirectoryRead(captured: unknown): Promise<ModelDirectoryDto> {
    const existing = this.directoryFlights.get(captured)
    if (existing !== undefined && existing.epoch === this.directoryEpoch) return existing.promise
    const epoch = ++this.directoryEpoch
    const cacheEpoch = this.directoryCache.beginRead()
    let flight!: { readonly generation: unknown; readonly epoch: number; readonly promise: Promise<ModelDirectoryDto> }
    const promise = (async (): Promise<ModelDirectoryDto> => {
      try {
        const result = await this.models.catalog()
        if (generationChanged(this.generation, captured) || this.disposed) {
          throw new SupersededReadError('remote connection changed while loading the model catalog')
        }
        const stale = (): boolean => this.disposed
          || this.directoryFlights.get(captured) !== flight
          || flight.epoch !== this.directoryEpoch
        if (stale()) {
          const newer = this.directoryFlights.get(captured)
          if (newer !== undefined && newer !== flight) return newer.promise
          const settled = this.directoryCache.snapshot(this.generation.getSnapshot())
          if (settled !== undefined && this.directoryCurrent) return settled
          throw new SupersededReadError('the model catalog read was superseded by a newer request')
        }
        if (!result.ok) {
          this.directoryCurrent = false
          throw new Error(`models.catalog failed: ${remoteFailureMessage(result.error)}`)
        }
        // copyDirectory normalizes the wire LocalizedText badge before caching.
        if (!this.directoryCache.publish(cacheEpoch, captured, result.value as unknown as ModelDirectoryDto)) {
          const newer = this.directoryFlights.get(captured)
          if (newer !== undefined && newer !== flight) return newer.promise
          const settled = this.directoryCache.snapshot(this.generation.getSnapshot())
          if (settled !== undefined && this.directoryCurrent) return settled
          throw new SupersededReadError('the model catalog read was superseded by a newer request')
        }
        this.directoryCurrent = true
        const directory = this.directoryCache.snapshot(captured)!
        // State is committed before callbacks: a synchronous listener sees the
        // new value and may invalidate it without the old caller overwriting
        // that newer decision afterwards.
        this.notifyDirectoryChanged()
        if (this.directoryFlights.get(captured) === flight && this.directoryCurrent && !this.disposed) return directory
        const newer = this.directoryFlights.get(captured)
        if (newer !== undefined && newer !== flight) return newer.promise
        throw new SupersededReadError('the model catalog read was superseded after publication')
      } finally {
        const ownsCurrentFlight = this.directoryFlights.get(captured) === flight
        if (ownsCurrentFlight) this.directoryFlights.delete(captured)
        // Physical settlement owns trailing-read convergence for EVERY starter
        // (observer, /model, About). An old generation or replaced flight may
        // neither clear nor consume the current generation's pending read.
        if (ownsCurrentFlight
          && !this.disposed
          && Object.is(this.generation.getSnapshot(), captured)
          && flight.epoch !== this.directoryEpoch
          && this.directoryFlights.get(captured) === undefined) {
          this.requestDirectoryRefresh()
        }
      }
    })()
    flight = { generation: captured, epoch, promise }
    this.directoryFlights.set(captured, flight)
    this.directoryCurrent = false
    this.notifyDirectoryChanged()
    return promise
  }

  /** The official Session domain clears every projection store before this
   *  adapter's generation callback, so an admitted generation may read the
   *  current retained binding without a second observation ledger. */
  private projectionCurrent(): boolean {
    const current = this.generation.getSnapshot()
    return current !== undefined && Object.is(current, this.projectionGeneration)
  }

  /** Exact mounted-display proof from the existing fenced hydrate/refold
   *  settlement. It never restricts ordinary retained-Session port reads. */
  markSessionCurrent(sessionId: string): void {
    const current = this.generation.getSnapshot()
    if (current === undefined) return
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return
    this.displayProof = { sessionId, generation: current, binding }
  }

  displaySessionSelection(sessionId: string): ModelSelectionDto | undefined {
    const proof = this.displayProof
    if (proof === undefined
      || proof.sessionId !== sessionId
      || !Object.is(proof.generation, this.generation.getSnapshot())
      || !Object.is(proof.binding, this.sessions.binding(sessionId))) return undefined
    return this.sessionSelection(sessionId)
  }

  /** Narrow synchronous reads never clone the whole model directory. */
  defaultSelection(): ModelSelectionDto | undefined {
    const current = this.generation.getSnapshot()
    if (current === undefined || !this.directoryCurrent) return undefined
    return this.directoryCache.project(current, directory => copySelection(directory.default))
  }

  displayEffort(selection: ModelSelectionDto): string | undefined {
    if (selection.reasoningEffort !== undefined) return selection.reasoningEffort
    const current = this.generation.getSnapshot()
    if (current === undefined || !this.directoryCurrent) return undefined
    return this.directoryCache.project(current, directory => {
      const effort = directory.groups
        .find(group => group.id === selection.provider)
        ?.models.find(model => model.id === selection.model)
        ?.reasoning?.defaultEffort
      return typeof effort === 'string' && effort !== '' ? effort : undefined
    })
  }

  /**
   * Persist the sessionless default through the ONE private, Owner-only
   * `piTuiDefaultModel/saveSelection` service (which delegates to the official
   * `agentDefaultModel.saveSelection`). Exactly one dispatch; the Client only
   * maps the settlement, it never retains a second authority.
   */
  async saveDefaultSelection(selection: ModelSelectionDto): Promise<WriteOutcome<void>> {
    // Client-boundary validation: the SAME normalizeModelSelection contract the
    // Direct adapter applies (provider/model non-empty, effort present-or-absent).
    const next = normalizeModelSelection(selection)
    if (next === undefined) {
      return { kind: 'rejected', error: { code: 'session/model-invalid', message: 'invalid model selection' } }
    }
    const captured = this.generation.getSnapshot()
    if (captured === undefined) return remoteNotDispatched()
    const remotes = this.piTuiDefaultModel
    if (remotes === undefined) {
      // A Client without the mounted private namespace must not claim a write.
      return {
        kind: 'rejected',
        error: { code: 'piTuiDefaultModel/unsupported', message: 'the Host sessionless default-model service is not mounted' },
      }
    }
    const wire: PiTuiDefaultModelSelection = {
      provider: next.provider,
      model: next.model,
      ...next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort },
    }
    // ONE private dispatch. The generated Remote THROWS on transport/envelope
    // failure, so normalize the throw to the result shape: a post-dispatch
    // failure is classified (never leaked as a bare rejection).
    const result = await remotes.saveSelection(wire).catch((error: unknown) => ({ ok: false as const, error }))
    let outcome: WriteOutcome<void>
    if (!result.ok) {
      outcome = classifyRemoteDefaultModelFailure(result.error)
    } else {
      const value: PiTuiDefaultModelSaveResult | undefined = result.value
      if (value !== undefined && value.kind === 'saved') {
        outcome = { kind: 'committed', value: undefined }
      } else if (value !== undefined && value.kind === 'refused') {
        outcome = {
          kind: 'rejected',
          error: { code: `piTuiDefaultModel/${value.reason}`, message: DEFAULT_MODEL_REFUSAL_MESSAGES[value.reason] },
        }
      } else {
        // A malformed success payload is never a fabricated commit.
        outcome = {
          kind: 'indeterminate',
          error: { code: 'piTuiDefaultModel/result-invalid', message: 'the Host returned an unusable default-model save result' },
        }
      }
    }
    // A committed/indeterminate write invalidates the SAME-generation cached
    // default (it may have changed without a provable value); a replacement
    // generation's cache is never touched. A proven rejection invalidates
    // nothing.
    if (!generationChanged(this.generation, captured)
      && (outcome.kind === 'committed' || outcome.kind === 'indeterminate')) {
      this.invalidateDirectory()
    }
    return outcome
  }

  sessionSelection(sessionId: string): ModelSelectionDto | undefined {
    if (this.disposed) return undefined
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined || !this.projectionCurrent()) return undefined
    const snapshot = binding.session.projections.faceOf('modelSelection').getSnapshot()
    const projected = projectedSelection(snapshot)
    if (projected.kind === 'selected') return projected.selection
    // Only a legally empty current Session may follow the current Host default;
    // an absent/malformed face stays unknown.
    return projected.kind === 'empty' ? this.defaultSelection() : undefined
  }

  async selectSessionModel(
    sessionId: string,
    selection: ModelSelectionDto,
    signal?: AbortSignal,
  ): Promise<OperationResult<ModelSelectionDto>> {
    // A provable PRE-dispatch cancellation is `cancelled` (never a throw: the
    // port settles, it does not reject).
    if (signal?.aborted === true) return { ownership: 'current', outcome: { kind: 'cancelled' } }
    const captured = this.generation.getSnapshot()
    if (captured === undefined) return { ownership: 'current', outcome: remoteNotDispatched() }
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) {
      return {
        ownership: 'current',
        outcome: remoteRejected('session/not-found', `session "${sessionId}" is not available`),
      }
    }    if (generationChanged(this.generation, captured)) {
      return { ownership: 'current', outcome: remoteNotDispatched() }
    }
    // Same-generation overlapping selections need their own owner token
    // (v2 §0.2.5): only the newest one still owns the surface.
    const epoch = ++this.writeEpoch
    // The official generated Remote THROWS on a transport/HTTP/envelope failure
    // (it does not resolve `{ok:false}`). Normalize the throw to the failure
    // shape so a post-dispatch transport failure is classified (v2 §0.7.1:
    // code-less/transport after dispatch = indeterminate), never a rejected
    // Promise.
    const result = await this.session.selectModel({
      sessionId,
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    }).catch((error: unknown) => ({ ok: false as const, error }))
    // Classify FIRST (v2 §0.2.2/§0.7.1: a Host refusal/success is provable
    // regardless of the generation), THEN mark local ownership. A superseded
    // result must not repaint or notify, but its settlement (including a
    // committed Session-local selection) is real and stays non-retryable.
    const normalized = !result.ok ? undefined : copySelection(result.value.selected)
    const outcome: WriteOutcome<ModelSelectionDto> = !result.ok
      ? classifyRemoteModelFailure(result.error)
      : normalized !== undefined
        ? { kind: 'committed', value: normalized }
        // §9.1/§0.3.1: the Host return supplies the normalized accepted
        // selection. Never fabricate the REQUESTED value as authority.
        : {
            kind: 'indeterminate',
            error: { code: 'session/model-result-invalid', message: 'the Host returned an unusable normalized selection' },
          }
    // Local ownership is lost by a reconnect, a newer selection, a REPLACED
    // binding generation for the same id, or a post-dispatch abort — none of
    // which proves non-commit (v2 §0.2.4). `binding(id)` is borrow-only,
    // so the exact-generation fence is IDENTITY, never mere presence: a same-id
    // release/re-retain yields a NEW binding on the same connection.
    const superseded = generationChanged(this.generation, captured)
      || epoch !== this.writeEpoch
      || !Object.is(binding, this.sessions.binding(sessionId))
      || Boolean(signal?.aborted)
    // Cache invalidation is a HOST-GENERATION fact, independent of UI
    // ownership: the Host best-effort saved (or may have saved) the global
    // default, so the cached default is no longer provable. A same-generation
    // operation must invalidate EVEN when it lost local ownership (`epoch`,
    // binding or abort) — only a real generation REPLACEMENT must not touch the
    // replacement generation's cache.
    if (!generationChanged(this.generation, captured)
      && (outcome.kind === 'committed' || outcome.kind === 'indeterminate')) {
      this.invalidateDirectory()
    }
    return { ownership: superseded ? 'superseded' : 'current', outcome }
  }

  /** Notify only after the cache/currentness state is committed. */
  private notifyDirectoryChanged(): void {
    for (const listener of [...this.directoryListeners]) listener()
  }

  /** Schedule at most one background read for the CURRENT generation. Events
   *  during a physical read mark ONE trailing read; physical settlement owns
   *  convergence regardless of who started that read. */
  private requestDirectoryRefresh(): void {
    const captured = this.generation.getSnapshot()
    if (this.disposed || captured === undefined || this.directoryListeners.size === 0) return
    if (this.directoryFlights.get(captured) !== undefined) return
    if (this.refreshScheduled?.generation === captured) return
    const schedule = this.directoryScheduler
    if (schedule === undefined) return
    this.refreshScheduled = { generation: captured }
    schedule('remote model directory refresh', async () => {
      // Keep the scheduled latch through one microtask so a synchronous event
      // burst coalesces before the physical read is dispatched.
      await Promise.resolve()
      if (this.refreshScheduled?.generation !== captured) return
      this.refreshScheduled = undefined
      if (this.disposed || !Object.is(this.generation.getSnapshot(), captured) || this.directoryListeners.size === 0) return
      await this.loadDirectory()
    })
  }

  /** Drop the cached Host-generation directory and every in-flight read's
   *  publication right. Local writes and all five Host events share this entry. */
  private invalidateDirectory(): void {
    if (this.disposed) return
    this.directoryEpoch += 1
    this.directoryCurrent = false
    this.directoryCache.invalidate()
    this.notifyDirectoryChanged()
    this.requestDirectoryRefresh()
  }

  /** Activate one mounted-surface observation. Subscriptions are installed
   *  BEFORE the initial read, so a synchronous Host notification cannot fall
   *  into the subscribe/read gap. */
  subscribeDirectoryChanges(
    listener: () => void,
    schedule: ModelDirectoryTaskScheduler,
  ): () => void {
    if (this.disposed) return () => {}
    const first = this.directoryListeners.size === 0
    this.directoryListeners.add(listener)
    this.directoryScheduler ??= schedule
    if (first) {
      const invalidate = (): void => { this.invalidateDirectory() }
      // The official `$on` returns one disposer per event; compose them without
      // changing the shared GenerationCache or creating another event pump.
      const disposers = MODEL_DIRECTORY_EVENTS.map(event => this.events?.$on(event, invalidate))
      this.disposeDirectoryEvents = () => { for (const dispose of disposers) dispose?.() }
      this.requestDirectoryRefresh()
    }
    return () => {
      this.directoryListeners.delete(listener)
      if (this.directoryListeners.size > 0) return
      this.disposeDirectoryEvents?.()
      this.disposeDirectoryEvents = undefined
      this.directoryScheduler = undefined
      this.refreshScheduled = undefined
    }
  }

  /** Assembly disposal seam: release every observer and revoke cache/in-flight
   *  publication before the Client Context disposal. */
  disposeCache(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeGenerationSubscription()
    this.disposeDirectoryEvents?.()
    this.disposeDirectoryEvents = undefined
    this.directoryListeners.clear()
    this.directoryScheduler = undefined
    this.refreshScheduled = undefined
    this.directoryEpoch += 1
    this.directoryCurrent = false
    this.directoryCache.invalidate()
    this.directoryFlights.clear()
    this.displayProof = undefined
  }

  async discoverModels(request: ModelDiscoveryRequest): Promise<readonly ModelInfoSummary[]> {
    // The official `llm/discoverModels(settingsNs, request, signal)` — the
    // same settings family the Direct adapter probes. A missing llm source,
    // a replaced Connection generation, or a Host refusal SURFACES as a
    // rejection: the wizard must distinguish a real failure from an empty
    // fallback list (never `[]`).
    if (this.llm === undefined) throw new Error('remote llm namespace is not available')
    const { signal, ...probe } = request
    signal?.throwIfAborted()
    const captured = this.generation.getSnapshot()
    if (captured === undefined) throw new Error('remote connection is not connected')
    const result = await this.llm.discoverModels(WIZARD_SETTINGS_NS, probe, signal).catch(
      (error: unknown) => ({ ok: false as const, error }),
    )
    signal?.throwIfAborted()
    if (generationChanged(this.generation, captured)) {
      throw new SupersededReadError('remote connection changed while discovering models')
    }
    if (!result.ok) throw new Error(`llm.discoverModels failed: ${remoteFailureMessage(result.error)}`)
    return result.value.map(model => ({
      id: model.id,
      ...model.name === undefined ? {} : { name: model.name },
    }))
  }

  listConfigurableProviders(): readonly ProviderDirectoryEntry[] | undefined {
    return undefined
  }
}
