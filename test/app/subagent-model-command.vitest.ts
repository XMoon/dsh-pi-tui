/**
 * `/model` target resolution for an interactive continuable subagent viewer:
 * the real model command hydrates from the CHILD projection, dispatches the
 * official child model selection port, keeps parent state untouched, and
 * fences one-shot/nested/archived/stale subjects.
 * @module @xmoon76/dsh-pi-tui/subagent-model-command.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createModelCommands, type ModelCommandDeps } from '../../src/tui/commands/models.ts'
import type { ModelDirectoryDto, ModelSelectionDto } from '../../src/runtime/catalog-port.ts'
import type { OperationResult, WriteOutcome } from '../../src/runtime/write-outcome.ts'
import type { SubagentSelectModelRequest } from '../../src/runtime/subagent-port.ts'
import type { ModelPickerDirectory, ModelPickerRequest, ModelPresentation } from '../../src/app/command/model-presentation.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'

const CHILD = 'child-a'
const PARENT = 'session-parent'
const DIRECTORY: ModelDirectoryDto = {
  default: { provider: 'parent-provider', model: 'parent-model' },
  routableProviders: ['child-provider'],
  groups: [{
    id: 'child-provider',
    name: 'Child Provider',
    models: [{ id: 'child-model', name: 'Child Model' }, { id: 'other-model', name: 'Other Model' }],
  }],
  failures: [],
}

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

interface ViewedSnapshot {
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly mode: 'continuable' | 'one-shot' | 'unknown'
  readonly access: 'interactive-direct-child' | 'readonly-one-shot' | 'readonly-nested'
  readonly viewerGeneration: number
}

function harness(options: { readonly selectResult?: OperationResult<ModelSelectionDto> } = {}) {
  const notices: Array<{ text: string; kind: string | undefined }> = []
  const outcomeNotices: Array<{ text: string; kind: string | undefined }> = []
  const selectCalls: Array<{ request: SubagentSelectModelRequest; signal: AbortSignal | undefined }> = []
  const pendingCalls: unknown[] = []
  const writerCalls: unknown[] = []
  const parentSelectCalls: unknown[] = []
  const childSelectionCalls: string[] = []
  const sessionSelectionCalls: string[] = []
  const refreshCalls = { count: 0 }
  const archives: Record<string, 'current' | 'archived' | 'unknown'> = {}
  let viewed: ViewedSnapshot | undefined = {
    parentSessionId: PARENT,
    childSessionId: CHILD,
    mode: 'continuable',
    access: 'interactive-direct-child',
    viewerGeneration: 7,
  }
  let selectResult: OperationResult<ModelSelectionDto> = options.selectResult ?? {
    ownership: 'current',
    outcome: { kind: 'committed', value: { provider: 'child-provider', model: 'child-model' } },
  }
  let selectHandler: ((request: SubagentSelectModelRequest, signal?: AbortSignal) => Promise<OperationResult<ModelSelectionDto>>) | undefined
  let directoryHandler: (() => Promise<ModelDirectoryDto>) | undefined
  const teamReadCalls = { count: 0 }
  const signal = new AbortController().signal
  const scope = { sessionId: PARENT } as never
  const liveScope = { sessionId: PARENT } as never
  let directory: ModelPickerDirectory | undefined
  let loadError: string | undefined
  let closed = false
  let captured: ModelPickerRequest | undefined

  const runner = {
    signal,
    currentSessionId: PARENT as string | undefined,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    catalog: {
      models: {
        available: () => true,
        loadDirectory: async () => directoryHandler === undefined ? DIRECTORY : await directoryHandler(),
        defaultSelection: () => ({ provider: 'parent-provider', model: 'parent-model' }),
        sessionSelection: (id: string) => {
          sessionSelectionCalls.push(id)
          return { provider: 'parent-provider', model: 'parent-model' }
        },
        childSessionSelection: (id: string) => {
          childSelectionCalls.push(id)
          return id === CHILD
            ? { provider: 'child-provider', model: 'child-model', reasoningEffort: 'high' }
            : undefined
        },
        selectSessionModel: async (...args: unknown[]) => {
          parentSelectCalls.push(args)
          return { ownership: 'current', outcome: { kind: 'committed', value: { provider: 'p', model: 'm' } } }
        },
        discoverModels: async () => [],
        listConfigurableProviders: () => [],
      },
      presets: { available: () => false },
      skills: { available: () => false },
    },
    captureSessionScope: () => scope,
    captureLiveSessionScope: () => liveScope,
    isSessionScopeCurrent: () => true,
    withWriter: async (...args: unknown[]) => {
      writerCalls.push(args)
      const task = args[1] as () => unknown
      return await task()
    },
    teamMode: {
      read: () => { teamReadCalls.count += 1; return { kind: 'unavailable', reason: 'x' } },
      subscribe: () => () => {},
      setEnabled: async () => ({ kind: 'refused', reason: 'x' }),
    },
    workspaceArchive: { archiveState: (id: string) => archives[id] ?? 'current' },
    viewedSubagent: () => viewed,
    selectSubagentModel: async (request: SubagentSelectModelRequest, selectSignal?: AbortSignal) => {
      selectCalls.push({ request, signal: selectSignal })
      if (selectHandler !== undefined) return await selectHandler(request, selectSignal)
      return selectResult
    },
    refreshStatus: () => { refreshCalls.count += 1 },
    updateWelcomeCard: () => {},
    setModelSelectionPending: (...args: unknown[]) => { pendingCalls.push(args) },
    sessionTransitionPending: () => false,
    backendKind: 'remote' as const,
    config: {},
  }
  const presentation: ModelPresentation = {
    notify: (text, kind) => { notices.push({ text, kind }) },
    open: (request) => {
      captured = request
      return {
        setLoading: () => {},
        setDirectory: (value) => { directory = value },
        setLoadError: (message) => { loadError = message },
        isDisposed: () => closed,
        close: () => { closed = true },
      }
    },
  }
  const deps = {
    runner,
    app: {} as never,
    modelPresentation: presentation,
    registerOne: () => {},
    recordCommandDraftDisposition: () => {},
    notifyOutcome: (text: string, kind?: 'info' | 'error') => { outcomeNotices.push({ text, kind }) },
  } as unknown as ModelCommandDeps
  const commands = createModelCommands(deps)
  return {
    commands, runner, notices, outcomeNotices, selectCalls, pendingCalls, writerCalls,
    parentSelectCalls, childSelectionCalls, sessionSelectionCalls, refreshCalls,
    archives, teamReadCalls, signal,
    get captured() { return captured },
    get directory() { return directory },
    get loadError() { return loadError },
    setViewed(next: ViewedSnapshot | undefined) { viewed = next },
    getViewed: () => viewed,
    setSelectResult(next: OperationResult<ModelSelectionDto>) { selectResult = next },
    setSelectHandler(handler: typeof selectHandler) { selectHandler = handler },
    setDirectoryHandler(handler: typeof directoryHandler) { directoryHandler = handler },
    reopen() { closed = false; directory = undefined; loadError = undefined; captured = undefined },
  }
}

async function openHydrated(h: ReturnType<typeof harness>): Promise<ModelPickerRequest> {
  const result = await h.commands.openModel('models')
  assert.deepEqual(result, { kind: 'success' })
  await flush()
  const request = h.captured
  assert.ok(request, 'the picker opened')
  return request
}

test('an interactive child picker hydrates from the child projection and commits through selectSubagentModel only', async () => {
  const h = harness()
  const request = await openHydrated(h)
  assert.equal(request.team, undefined, 'a child model picker never shows the parent Team toggle')
  assert.equal(h.teamReadCalls.count, 0, 'the parent Team control is never even read')
  assert.deepEqual(h.childSelectionCalls, [CHILD])
  assert.deepEqual(h.sessionSelectionCalls, [], 'the parent session selection is not substituted for the child')
  assert.deepEqual(h.directory, {
    directory: DIRECTORY,
    current: { provider: 'child-provider', model: 'child-model', reasoningEffort: 'high' },
  })
  assert.equal(h.loadError, undefined)

  const applied = await request.apply({ provider: 'child-provider', model: 'other-model', reasoningEffort: 'low' })
  assert.equal(applied, 'committed')
  assert.deepEqual(h.selectCalls, [{
    request: {
      childSessionId: CHILD,
      provider: 'child-provider',
      model: 'other-model',
      reasoningEffort: 'low',
    },
    signal: h.signal,
  }])
  assert.deepEqual(h.parentSelectCalls, [], 'the parent Session model is never selected')
  assert.deepEqual(h.writerCalls, [], 'the parent Session writer barrier does not own the child write')
  assert.deepEqual(h.pendingCalls, [], 'the parent ModelSelectionOwner marker is never touched')
  assert.equal(h.refreshCalls.count, 1, 'the status refresh follows the authoritative child projection')
  assert.equal(h.outcomeNotices.length, 1, 'the committed child selection publishes one outcome notice')
})

test('child model rejections stay in the picker, cancellations are silent, and indeterminate settles unconfirmed', async () => {
  const h = harness()
  const request = await openHydrated(h)

  h.setSelectResult({
    ownership: 'current',
    outcome: { kind: 'rejected', error: { code: 'subagent/model-unavailable', message: 'route gone' } },
  })
  assert.equal(await request.apply({ provider: 'p', model: 'm' }), 'rejected')
  assert.ok(h.notices.some(notice => notice.text === 'model selection: route gone' && notice.kind === 'error'))
  assert.equal(h.refreshCalls.count, 0)

  h.setSelectResult({ ownership: 'current', outcome: { kind: 'cancelled' } })
  assert.equal(await request.apply({ provider: 'p', model: 'm' }), 'cancelled')
  assert.equal(h.notices.length, 1, 'cancellation adds no error notice')

  h.setSelectResult({
    ownership: 'current',
    outcome: { kind: 'indeterminate', error: { code: 'subagent/model-selection-unconfirmed', message: 'no receipt' } },
  })
  assert.equal(await request.apply({ provider: 'p', model: 'm' }), 'indeterminate')
  assert.ok(h.notices.some(notice =>
    notice.text === 'model selection unconfirmed: no receipt — refresh or check child status' && notice.kind === 'error'))
  assert.equal(h.refreshCalls.count, 1)
  assert.deepEqual(h.pendingCalls, [])
})

test('one-shot and readonly-nested viewers refuse /model before opening any picker', async () => {
  for (const viewed of [
    { parentSessionId: PARENT, childSessionId: CHILD, mode: 'one-shot', access: 'readonly-one-shot', viewerGeneration: 7 },
    { parentSessionId: PARENT, childSessionId: CHILD, mode: 'continuable', access: 'readonly-nested', viewerGeneration: 7 },
  ] as const) {
    const h = harness()
    h.setViewed(viewed)
    assert.deepEqual(await h.commands.openModel('models'), {
      kind: 'error',
      text: 'Model selection is only available for continuable subagents',
    })
    assert.equal(h.captured, undefined, 'no picker presentation was opened')
    assert.deepEqual(h.selectCalls, [])
  }
})

test('archived or unknown child/parent refuses the child write before dispatch', async () => {
  for (const target of [CHILD, PARENT]) {
    for (const state of ['archived', 'unknown'] as const) {
      const h = harness()
      const request = await openHydrated(h)
      h.archives[target] = state
      assert.equal(await request.apply({ provider: 'p', model: 'm' }), 'cancelled')
      assert.deepEqual(h.selectCalls, [], `${target} ${state} dispatches no model write`)
      assert.ok(h.notices.some(notice => notice.kind === 'info'
        && notice.text === (state === 'archived'
          ? 'Session archived — resolve or unarchive'
          : 'Session archive state is unknown — reopen the Session to continue')))
      assert.equal(h.refreshCalls.count, 1)
    }
  }
})

test('viewer switch or close invalidates an in-flight child switch and never notifies the replacement', async () => {
  const h = harness()
  let release!: (result: OperationResult<ModelSelectionDto>) => void
  h.setSelectHandler(() => new Promise<OperationResult<ModelSelectionDto>>(resolve => { release = resolve }))
  const request = await openHydrated(h)
  const pending = request.apply({ provider: 'p', model: 'm' })
  assert.equal(h.selectCalls.length, 1)
  h.setViewed({ ...h.getViewed()!, viewerGeneration: 8 })
  release({ ownership: 'current', outcome: { kind: 'committed', value: { provider: 'p', model: 'm' } } })
  assert.equal(await pending, 'superseded')
  assert.deepEqual(h.notices, [], 'no stale notice reaches the replacement viewer')
  assert.equal(h.refreshCalls.count, 0)

  // Applying after the viewer already moved never dispatches at all.
  h.setViewed({ ...h.getViewed()!, viewerGeneration: 9 })
  const before = h.selectCalls.length
  assert.equal(await request.apply({ provider: 'p', model: 'm' }), 'superseded')
  assert.equal(h.selectCalls.length, before)
})

test('a viewer switch during the directory read closes the stale loading picker without hydrating it', async () => {
  const h = harness()
  let release!: (directory: ModelDirectoryDto) => void
  h.setDirectoryHandler(() => new Promise<ModelDirectoryDto>(resolve => { release = resolve }))
  const opened = await h.commands.openModel('models')
  assert.deepEqual(opened, { kind: 'success' })
  const request = h.captured
  assert.ok(request)
  h.setViewed({ ...h.getViewed()!, viewerGeneration: 8 })
  release(DIRECTORY)
  await flush()
  assert.equal(h.directory, undefined, 'the stale child catalog never hydrates the picker')
  assert.equal(h.loadError, undefined)
  assert.equal(request.isCurrent(), false)
})
