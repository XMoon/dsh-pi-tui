/** Per-open read/write orchestration for the official auxiliary-model
 * Settings sections (`auxiliary-model` + `auxiliary-model-<taskId>`).
 * Host persistence remains with ConfigPort. */
import type {
  AuxiliaryDefaultModelChoice,
  AuxiliaryDefaultPreference,
  AuxiliaryModelMutation,
  AuxiliaryModelRoute,
  AuxiliaryModelsConfigPort,
  AuxiliaryTaskModelChoice,
  AuxiliaryTaskPreferenceValue,
  SectionMutationOutcome,
  SectionRead,
} from '../../runtime/config-port.ts'
import type { AuxiliarySlotDto, ModelDirectoryDto } from '../../runtime/catalog-port.ts'
import { safeErrorMessage } from '../../runtime/process/errors.ts'

export type AuxiliaryModelRowStatusKind = 'saving' | 'verified' | 'not-saved' | 'unverified' | 'outcome-unconfirmed'

export interface AuxiliaryModelRowStatus {
  readonly kind: AuxiliaryModelRowStatusKind
  readonly text: string
}

export type AuxiliaryModelsCatalogState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly directory: ModelDirectoryDto }
  | { readonly kind: 'failed'; readonly reason: string }

export type AuxiliaryModelCommitResult = 'dispatched' | 'no-op' | 'refused'

export interface AuxiliaryModelRowSnapshot {
  readonly kind: 'default' | 'task'
  readonly ns: string
  readonly taskId?: string
  readonly label: string
  readonly source: SectionRead<AuxiliaryDefaultPreference> | SectionRead<AuxiliaryTaskPreferenceValue>
  readonly current: boolean
  readonly effectiveModel?: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice
  readonly savedModelExplicit: boolean
  readonly reasoningEffort?: string
  readonly previewRoute?: AuxiliaryModelRoute
  readonly availableEfforts: readonly { readonly id: string; readonly name: string }[]
  readonly canSelectEffort: boolean
  readonly defaultEffortLabel: string
  readonly noticeText?: string
  readonly editable: boolean
  readonly refreshRequired: boolean
  readonly status?: AuxiliaryModelRowStatus
}

export interface AuxiliaryModelsSettingsSnapshot {
  readonly loading: boolean
  readonly saving: boolean
  readonly revision: number
  readonly catalogState: AuxiliaryModelsCatalogState
  readonly refreshError?: string
  readonly rows: readonly AuxiliaryModelRowSnapshot[]
}

export interface AuxiliaryModelsSettingsControllerDeps {
  readonly config: AuxiliaryModelsConfigPort
  readonly configReadiness: () => 'ready' | 'stale' | 'unavailable'
  readonly catalog: { loadDirectory(signal?: AbortSignal): Promise<ModelDirectoryDto> }
  readonly requestRender: () => void
  readonly onAuthoritativeChange?: () => void
  readonly runOwned: (label: string, task: () => Promise<void>) => void
}

interface RowState {
  source: SectionRead<AuxiliaryDefaultPreference> | SectionRead<AuxiliaryTaskPreferenceValue>
  refreshRequired?: boolean
  status?: AuxiliaryModelRowStatus
}

type ReadySource = Extract<AuxiliaryModelRowSnapshot['source'], { kind: 'ready' }>

const AUXILIARY_MODEL_NS = 'auxiliary-model'

const NOTICE_TEXT: Readonly<Record<NonNullable<AuxiliarySlotDto['notice']>, string>> = {
  history: 'Timeline may send conversation history to another provider.',
  fullAccess: 'This model can approve tool calls with full access.',
  sessionLog: 'Title requests can go to another provider. With session log upload on, DeepSeek may also receive session events and environment details.',
}

function sameModelChoice(
  left: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined,
  right: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined,
): boolean {
  if (typeof left === 'string' || left === undefined) return left === right
  if (typeof right === 'string' || right === undefined) return false
  return left.provider === right.provider && left.model === right.model
}

function readyCurrent(
  source: AuxiliaryRowSource,
  live: AuxiliaryRowSource,
): boolean {
  return source.kind === 'ready' && live.kind === 'ready'
    && Object.is(source.generation, live.generation) && source.revision === live.revision
}

type AuxiliaryRowSource = SectionRead<AuxiliaryDefaultPreference> | SectionRead<AuxiliaryTaskPreferenceValue>

function validRoute(route: AuxiliaryModelRoute | undefined): AuxiliaryModelRoute | undefined {
  return route !== undefined && route.provider !== '' && route.model !== '' ? route : undefined
}

function availableEffortsOf(
  directory: ModelDirectoryDto,
  route: AuxiliaryModelRoute | undefined,
): readonly { readonly id: string; readonly name: string }[] {
  if (route === undefined) return []
  const model = directory.groups.find(group => group.id === route.provider)
    ?.models.find(entry => entry.id === route.model)
  return (model?.reasoning?.efforts ?? []).map(effort => ({ id: effort.id, name: effort.name }))
}

function sameSourceShape(source: AuxiliaryRowSource): source is ReadySource {
  return source.kind === 'ready'
}

export class AuxiliaryModelsSettingsController {
  private readonly deps: AuxiliaryModelsSettingsControllerDeps
  private readonly rowsState = new Map<string, RowState>([
    [AUXILIARY_MODEL_NS, { source: { kind: 'unavailable', reason: 'Loading Host settings…' } }],
  ])
  private loading = false
  private saving = false
  private revision = 0
  private operation = 0
  private disposed = false
  private started = false
  private refreshError: string | undefined
  private catalogState: AuxiliaryModelsCatalogState = { kind: 'loading' }
  private catalogAbort: AbortController | undefined

  constructor(deps: AuxiliaryModelsSettingsControllerDeps) {
    this.deps = deps
  }

  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.refresh()
  }

  private changed(): void {
    this.revision += 1
    this.deps.requestRender()
  }

  private readFor(ns: string): AuxiliaryRowSource {
    return ns === AUXILIARY_MODEL_NS ? this.deps.config.readDefault() : this.deps.config.readTask(ns)
  }

  private slotOf(ns: string): AuxiliarySlotDto | undefined {
    if (this.catalogState.kind !== 'ready') return undefined
    return (this.catalogState.directory.auxiliarySlots ?? []).find(slot => slot.settingsNs === ns)
  }

  private effectiveModelOf(source: ReadySource, slot: AuxiliarySlotDto | undefined): AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined {
    if (slot === undefined) return (source.effective as AuxiliaryDefaultPreference).model
    const task = source.effective as AuxiliaryTaskPreferenceValue
    return task.model ?? slot.defaultModel
  }

  snapshot(): AuxiliaryModelsSettingsSnapshot {
    const directory = this.catalogState.kind === 'ready' ? this.catalogState.directory : undefined
    const sharedState = this.rowsState.get(AUXILIARY_MODEL_NS)
    const sharedReady = sharedState !== undefined && sameSourceShape(sharedState.source) ? sharedState.source : undefined
    const sharedModel = sharedReady === undefined ? undefined : (sharedReady.effective as AuxiliaryDefaultPreference).model
    const sharedEffort = sharedReady === undefined ? undefined : sharedReady.effective.reasoningEffort
    const rows: AuxiliaryModelRowSnapshot[] = []
    if (sharedState !== undefined) {
      rows.push(this.buildRow('default', AUXILIARY_MODEL_NS, undefined, sharedState, sharedModel, sharedEffort, directory))
    }
    if (directory !== undefined) {
      for (const slot of directory.auxiliarySlots ?? []) {
        const state = this.rowsState.get(slot.settingsNs)
        if (state === undefined || state.source.kind === 'unavailable') continue
        rows.push(this.buildRow('task', slot.settingsNs, slot, state, sharedModel, sharedEffort, directory))
      }
    }
    return {
      loading: this.loading,
      saving: this.saving,
      revision: this.revision,
      catalogState: this.catalogState,
      ...this.refreshError === undefined ? {} : { refreshError: this.refreshError },
      rows,
    }
  }

  private buildRow(
    kind: 'default' | 'task',
    ns: string,
    slot: AuxiliarySlotDto | undefined,
    state: RowState,
    sharedModel: AuxiliaryDefaultModelChoice | undefined,
    sharedEffort: string | undefined,
    directory: ModelDirectoryDto | undefined,
  ): AuxiliaryModelRowSnapshot {
    const source = state.source
    const live = this.readFor(ns)
    const current = state.refreshRequired !== true && this.deps.configReadiness() === 'ready' && readyCurrent(source, live)
    const readySource = source.kind === 'ready' ? source : undefined
    const effectiveModel = readySource === undefined ? undefined : this.effectiveModelOf(readySource, slot)
    const savedModelExplicit = kind === 'default'
      ? true
      : readySource !== undefined && (readySource.effective as AuxiliaryTaskPreferenceValue).model !== undefined
    const reasoningEffort = readySource?.effective.reasoningEffort
    const previewRoute = directory === undefined ? undefined : this.previewRouteOf(effectiveModel, sharedModel, directory)
    const availableEfforts = directory === undefined ? [] : availableEffortsOf(directory, previewRoute)
    const label = kind === 'default'
      ? 'Default auxiliary model'
      : slot!.id === 'session-title' ? 'Session titles' : slot!.label
    return {
      kind,
      ns,
      ...slot === undefined ? {} : { taskId: slot.id },
      label,
      source,
      current,
      ...effectiveModel === undefined ? {} : { effectiveModel },
      savedModelExplicit,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      ...previewRoute === undefined ? {} : { previewRoute },
      availableEfforts,
      canSelectEffort: availableEfforts.length > 0 || reasoningEffort !== undefined,
      defaultEffortLabel: this.defaultEffortLabelOf(kind, slot, effectiveModel, sharedEffort, availableEfforts),
      ...slot?.notice === undefined ? {} : { noticeText: NOTICE_TEXT[slot.notice] },
      editable: !this.loading && !this.saving && current,
      refreshRequired: state.refreshRequired === true,
      ...state.status === undefined ? {} : { status: state.status },
    }
  }

  private previewRouteOf(
    effectiveModel: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined,
    sharedModel: AuxiliaryDefaultModelChoice | undefined,
    directory: ModelDirectoryDto,
  ): AuxiliaryModelRoute | undefined {
    if (effectiveModel === undefined) return undefined
    const target = effectiveModel === 'auxiliary' ? sharedModel : effectiveModel
    if (target === undefined) return undefined
    if (target === 'automatic') {
      const automatic = directory.auxiliaryAutomatic
      return automatic === 'primary' ? validRoute(directory.default) : validRoute(automatic ?? undefined)
    }
    if (target === 'primary') return validRoute(directory.default)
    if (typeof target === 'string') return undefined
    return validRoute(target)
  }

  private defaultEffortLabelOf(
    kind: 'default' | 'task',
    slot: AuxiliarySlotDto | undefined,
    effectiveModel: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice | undefined,
    sharedEffort: string | undefined,
    availableEfforts: readonly { readonly id: string; readonly name: string }[],
  ): string {
    if (kind === 'task' && slot !== undefined) {
      if (slot.defaultEffort === 'lowest') {
        const lowest = availableEfforts[0]
        return lowest === undefined ? 'Default' : `Default (${lowest.name})`
      }
      if (slot.defaultEffort === 'inherit' && effectiveModel === 'auxiliary' && sharedEffort !== undefined) {
        const matched = availableEfforts.find(effort => effort.id === sharedEffort)
        return matched === undefined ? `Unavailable · ${sharedEffort}` : `Default (${matched.name})`
      }
    }
    return 'Default'
  }

  /** Read the active membership again and apply one successful refresh. */
  private settleRefreshRows(configFulfilled: boolean): void {
    if (!configFulfilled) {
      for (const state of this.rowsState.values()) state.refreshRequired = true
      return
    }
    const directory = this.catalogState.kind === 'ready' ? this.catalogState.directory : undefined
    const activeNs = [AUXILIARY_MODEL_NS, ...(directory?.auxiliarySlots ?? []).map(slot => slot.settingsNs)]
    for (const ns of activeNs) {
      const fresh = this.readFor(ns)
      const state = this.rowsState.get(ns)
      if (fresh.kind === 'ready') {
        if (state === undefined) {
          this.rowsState.set(ns, { source: fresh })
        } else {
          state.source = fresh
          delete state.refreshRequired
          delete state.status
        }
        continue
      }
      if (ns !== AUXILIARY_MODEL_NS && fresh.kind === 'unavailable') {
        this.rowsState.delete(ns)
        continue
      }
      if (state === undefined) {
        this.rowsState.set(ns, { source: fresh, refreshRequired: true })
      } else {
        if (state.source.kind !== 'ready') state.source = fresh
        state.refreshRequired = true
      }
    }
  }

  refresh(): boolean {
    if (this.disposed || this.saving) return false
    this.catalogAbort?.abort()
    const abort = new AbortController()
    this.catalogAbort = abort
    const token = ++this.operation
    this.loading = true
    this.refreshError = undefined
    this.changed()
    this.deps.runOwned('auxiliary model settings refresh', async () => {
      try {
        const results = await Promise.allSettled([
          this.deps.config.refresh(),
          this.deps.catalog.loadDirectory(abort.signal),
        ])
        if (this.disposed || token !== this.operation) return
        const catalogResult = results[1]!
        if (catalogResult.status === 'rejected') {
          this.catalogState = { kind: 'failed', reason: safeErrorMessage(catalogResult.reason) }
        } else {
          this.catalogState = { kind: 'ready', directory: catalogResult.value }
        }
        const configResult = results[0]!
        if (configResult.status === 'rejected') this.refreshError = safeErrorMessage(configResult.reason)
        this.settleRefreshRows(configResult.status === 'fulfilled')
        this.deps.onAuthoritativeChange?.()
        this.changed()
      } finally {
        if (!this.disposed && token === this.operation) {
          this.loading = false
          this.changed()
        }
      }
    })
    return true
  }

  private presentFence(ns: string, state: RowState): boolean {
    const live = this.readFor(ns)
    if (this.deps.configReadiness() !== 'ready' || state.refreshRequired === true || !readyCurrent(state.source, live)) {
      state.refreshRequired = true
      state.status = { kind: 'not-saved', text: 'Model settings changed elsewhere. Refresh to see the latest values.' }
      this.changed()
      return false
    }
    return true
  }

  commitModel(ns: string, target: AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice): AuxiliaryModelCommitResult {
    if (this.disposed || this.loading || this.saving) return 'refused'
    const state = this.rowsState.get(ns)
    if (state === undefined || state.source.kind !== 'ready') return 'refused'
    const slot = ns === AUXILIARY_MODEL_NS ? undefined : this.slotOf(ns)
    if (ns !== AUXILIARY_MODEL_NS && slot === undefined) return 'refused'
    const effectiveModel = this.effectiveModelOf(state.source, slot)
    if (sameModelChoice(target, effectiveModel) && state.source.effective.reasoningEffort === undefined) return 'no-op'
    if (!this.presentFence(ns, state)) return 'refused'
    return this.dispatch(ns, state, { kind: 'set-model', model: target })
  }

  commitEffort(ns: string, effort: string | undefined): AuxiliaryModelCommitResult {
    if (this.disposed || this.loading || this.saving) return 'refused'
    const state = this.rowsState.get(ns)
    if (state === undefined || state.source.kind !== 'ready') return 'refused'
    if (state.source.effective.reasoningEffort === effort) return 'no-op'
    if (!this.presentFence(ns, state)) return 'refused'
    const mutation: AuxiliaryModelMutation<AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice> = effort === undefined
      ? { kind: 'clear-effort' }
      : { kind: 'set-effort', reasoningEffort: effort }
    return this.dispatch(ns, state, mutation)
  }

  private dispatch(
    ns: string,
    state: RowState,
    mutation: AuxiliaryModelMutation<AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice>,
  ): 'dispatched' {
    const base = state.source as ReadySource
    const token = ++this.operation
    this.saving = true
    state.status = { kind: 'saving', text: 'Saving…' }
    this.changed()
    this.deps.runOwned('auxiliary model settings save', async () => {
      try {
        await this.settle(ns, state, base, mutation, token)
      } finally {
        if (!this.disposed && token === this.operation) {
          this.saving = false
          this.changed()
        }
      }
    })
    return 'dispatched'
  }

  private readbackMatches(readback: ReadySource, mutation: AuxiliaryModelMutation<AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice>): boolean {
    switch (mutation.kind) {
      case 'set-model':
        return sameModelChoice(readback.effective.model, mutation.model)
          && readback.effective.reasoningEffort === readback.inherited.reasoningEffort
      case 'set-effort':
        return readback.effective.reasoningEffort === mutation.reasoningEffort
      case 'clear-effort':
        return readback.effective.reasoningEffort === readback.inherited.reasoningEffort
    }
  }

  private async settle(
    ns: string,
    state: RowState,
    base: ReadySource,
    mutation: AuxiliaryModelMutation<AuxiliaryDefaultModelChoice | AuxiliaryTaskModelChoice>,
    token: number,
  ): Promise<void> {
    let outcome: SectionMutationOutcome
    try {
      outcome = ns === AUXILIARY_MODEL_NS
        ? await this.deps.config.mutateDefault(mutation as AuxiliaryModelMutation<AuxiliaryDefaultModelChoice>, base.revision, base.generation)
        : await this.deps.config.mutateTask(ns, mutation as AuxiliaryModelMutation<AuxiliaryTaskModelChoice>, base.revision, base.generation)
    } catch (error) {
      outcome = { kind: 'outcome-unconfirmed', reason: safeErrorMessage(error) }
    }
    if (outcome.kind === 'accepted') {
      const readback = this.readFor(ns)
      const verified = this.deps.configReadiness() === 'ready' && readback.kind === 'ready'
        && Object.is(readback.generation, base.generation)
        && this.readbackMatches(readback, mutation)
      if (verified) this.deps.onAuthoritativeChange?.()
      if (this.disposed || token !== this.operation) return
      if (verified) {
        state.source = readback
        state.status = { kind: 'verified', text: 'Saved' }
        state.refreshRequired = false
      } else {
        state.status = { kind: 'unverified', text: 'Could not confirm save. Refresh before trying again.' }
        state.refreshRequired = true
      }
      this.changed()
      return
    }
    if (this.disposed || token !== this.operation) return
    if (outcome.kind === 'conflict') {
      state.status = { kind: 'not-saved', text: 'Model settings changed elsewhere. Refresh to see the latest values.' }
      state.refreshRequired = true
    } else if (outcome.kind === 'rejected') {
      state.status = { kind: 'not-saved', text: outcome.reason }
      state.refreshRequired = false
    } else {
      state.status = { kind: 'outcome-unconfirmed', text: 'Could not confirm save. Refresh before trying again.' }
      state.refreshRequired = true
    }
    this.changed()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.operation += 1
    this.catalogAbort?.abort()
  }
}
