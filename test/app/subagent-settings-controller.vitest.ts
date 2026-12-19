/** Application-controller evidence over typed ConfigPort fakes; persistence and wire are qualified separately. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { isDeepStrictEqual } from 'node:util'
import { HostNumericSettingsController, type HostNumericSettingsField, type HostNumericSettingsPort } from '../../src/app/command/host-numeric-settings.ts'
import { SubagentSettingsController } from '../../src/app/command/subagent-settings.ts'
import type {
  FieldPatch,
  SectionMutationOutcome,
  SectionPatch,
  SectionRead,
  SubagentLimits,
  SubagentModelSelection,
  SubagentAllowedModelRoute,
} from '../../src/runtime/config-port.ts'

const HOST_A = Object.freeze({ id: 'host-a' })
const HOST_B = Object.freeze({ id: 'host-b' })
const ROUTE: SubagentAllowedModelRoute = { provider: 'provider-a', model: 'model-a' }

type Ready<T extends object> = Extract<SectionRead<T>, { kind: 'ready' }>

function ready<T extends object>(generation: object, revision: number, effective: T, inherited: T): Ready<T> {
  const fields = new Set([...Object.keys(effective), ...Object.keys(inherited)])
  const overridden = Object.fromEntries([...fields].map(field => [
    field,
    !isDeepStrictEqual((effective as Record<string, unknown>)[field], (inherited as Record<string, unknown>)[field]),
  ])) as Readonly<Record<keyof T, boolean>>
  return { kind: 'ready', generation, revision, effective, inherited, overridden }
}

function held() {
  return { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() }
}

type Held = ReturnType<typeof held>
interface MutationPlan {
  readonly hold?: Held
  readonly outcome?: SectionMutationOutcome
  readonly apply?: boolean
  readonly afterMutation?: () => void
}

class SettingsSection<T extends object> {
  state: SectionRead<T>
  readonly calls: Array<{ readonly patch: SectionPatch<T>; readonly revision: number; readonly generation: object }> = []
  readonly plans: MutationPlan[] = []
  refreshCalls = 0

  constructor(state: SectionRead<T>) { this.state = state }
  read(): SectionRead<T> { return this.state }
  async refresh(): Promise<void> { this.refreshCalls += 1 }

  async mutate(patch: SectionPatch<T>, revision: number, generation: object): Promise<SectionMutationOutcome> {
    this.calls.push({ patch: structuredClone(patch), revision, generation })
    const plan = this.plans.shift() ?? {}
    const outcome = plan.outcome ?? { kind: 'accepted' as const }
    if (plan.hold !== undefined) {
      plan.hold.entered.resolve()
      await plan.hold.released.promise
    }
    if (plan.afterMutation !== undefined) plan.afterMutation()
    else if ((plan.apply ?? outcome.kind === 'accepted') && this.state.kind === 'ready') {
      const next: Record<string, unknown> = Object.create(null)
      for (const [field, value] of Object.entries(this.state.effective as object)) next[field] = value
      for (const [field, value] of Object.entries(patch)) {
        const edit = value as FieldPatch<unknown>
        next[field] = edit.kind === 'reset'
          ? (this.state.inherited as Record<string, unknown>)[field]
          : edit.value
      }
      this.state = ready(this.state.generation, revision + 1, next as T, this.state.inherited)
    }
    return outcome
  }
}

async function harness(options: {
  readonly limits?: SectionRead<SubagentLimits>
  readonly selection?: SectionRead<SubagentModelSelection>
} = {}) {
  const limits = new SettingsSection<SubagentLimits>(options.limits ?? ready(HOST_A, 41,
    { maxDepth: 1, maxActiveSubagents: 8 }, { maxDepth: 1, maxActiveSubagents: 8 }))
  const selection = new SettingsSection<SubagentModelSelection>(options.selection ?? ready<SubagentModelSelection>(HOST_A, 82,
    { enabled: false, allowedModels: [ROUTE] }, { enabled: false, allowedModels: [ROUTE] }))
  const tasks: Array<{ readonly label: string; readonly promise: Promise<void> }> = []
  const errors: unknown[] = []
  const renders = { count: 0 }
  const changes = { count: 0 }
  const controller = new SubagentSettingsController({
    limits,
    selection,
    requestRender: () => { renders.count += 1 },
    onAuthoritativeChange: () => { changes.count += 1 },
    runOwned: (label, task) => {
      const promise = task()
      promise.catch(error => { errors.push(error) })
      tasks.push({ label, promise })
    },
  })
  controller.start()
  await tasks[0]!.promise
  return { controller, limits, selection, tasks, errors, renders, changes }
}

type Harness = Awaited<ReturnType<typeof harness>>
function latest(h: Harness, label = 'subagent settings save'): Promise<void> {
  const task = [...h.tasks].reverse().find(item => item.label === label)
  assert.ok(task, `expected owned task "${label}"`)
  return task.promise
}

function stageBoth(h: Harness, depth = '2'): void {
  h.controller.setNumber('maxDepth', depth)
  h.controller.toggleEnabled()
}

test('Limits dispatches first at the captured revision and pending Save freezes duplicate writes and edits', async t => {
  const h = await harness()
  const first = held()
  const second = held()
  t.onTestFinished(() => { first.released.resolve(); second.released.resolve() })
  h.limits.plans.push({ hold: first })
  h.selection.plans.push({ hold: second })
  stageBoth(h, '0')
  h.controller.save()
  await first.entered.promise
  assert.equal(h.limits.calls.length, 1)
  assert.equal(h.selection.calls.length, 0)
  assert.equal(h.controller.snapshot().saving, true)
  assert.equal(h.controller.snapshot().selection.status?.kind, 'saving')
  const before = h.controller.snapshot()
  h.controller.save()
  h.controller.setNumber('maxDepth', '7')
  h.controller.toggleEnabled()
  assert.equal(h.tasks.filter(task => task.label === 'subagent settings save').length, 1)
  assert.deepEqual(h.controller.snapshot().limits.patch, before.limits.patch)
  assert.deepEqual(h.controller.snapshot().selection.patch, before.selection.patch)
  assert.deepEqual(h.limits.calls[0], {
    patch: { maxDepth: { kind: 'set', value: 0 } }, revision: 41, generation: HOST_A,
  })

  first.released.resolve()
  await second.entered.promise
  assert.equal(h.controller.snapshot().limits.status?.kind, 'verified')
  assert.equal(h.controller.snapshot().limits.dirty, false)
  assert.equal(h.controller.snapshot().selection.status?.kind, 'saving')
  assert.equal(h.controller.snapshot().saving, true)
  assert.deepEqual(h.selection.calls[0], {
    patch: { enabled: { kind: 'set', value: true } }, revision: 82, generation: HOST_A,
  })
  h.controller.save()
  assert.equal(h.selection.calls.length, 1)
  second.released.resolve()
  await latest(h)
  assert.equal(h.controller.snapshot().saved, true)
  assert.equal(h.controller.snapshot().dirty, false)
  assert.deepEqual(h.errors, [])
})

for (const failed of ['limits', 'selection'] as const) {
  test(`${failed === 'limits' ? 'Limits rejection still permits Selection success' : 'Selection rejection preserves Limits success'} and retains only the failed draft`, async t => {
    const h = await harness()
    const first = held()
    const second = held()
    t.onTestFinished(() => { first.released.resolve(); second.released.resolve() })
    h.limits.plans.push({ hold: first, ...(failed === 'limits' ? { outcome: { kind: 'rejected', reason: 'Limits policy refused' } as const } : {}) })
    h.selection.plans.push({ hold: second, ...(failed === 'selection' ? { outcome: { kind: 'rejected', reason: 'Selection policy refused' } as const } : {}) })
    stageBoth(h)
    h.controller.save()
    await first.entered.promise
    assert.equal(h.selection.calls.length, 0)
    first.released.resolve()
    await second.entered.promise
    const between = h.controller.snapshot()
    assert.equal(between.limits.status?.kind, failed === 'limits' ? 'not-saved' : 'verified')
    assert.equal(between.limits.dirty, failed === 'limits')
    assert.equal(between.selection.status?.kind, 'saving')
    assert.equal(between.saved, false)
    assert.equal(h.limits.calls[0]?.revision, 41)
    assert.equal(h.selection.calls[0]?.revision, 82)
    second.released.resolve()
    await latest(h)
    const snapshot = h.controller.snapshot()
    assert.equal(snapshot.limits.dirty, failed === 'limits')
    assert.equal(snapshot.selection.dirty, failed === 'selection')
    assert.equal(snapshot.limits.status?.kind, failed === 'limits' ? 'not-saved' : 'verified')
    assert.equal(snapshot.selection.status?.kind, failed === 'selection' ? 'not-saved' : 'verified')
    assert.equal(snapshot.saved, false)
    assert.deepEqual(snapshot[failed].patch, failed === 'limits'
      ? { maxDepth: { kind: 'set', value: 2 } }
      : { enabled: { kind: 'set', value: true } })
  })
}

test('removing the last allowed route while enabled retains the route and dispatches no write', async () => {
  const h = await harness({ selection: ready<SubagentModelSelection>(HOST_A, 82,
    { enabled: true, allowedModels: [ROUTE] }, { enabled: true, allowedModels: [] }) })
  h.controller.toggleRoute(ROUTE)
  assert.match(h.controller.snapshot().issues.allowedModels ?? '', /Disable model selection/u)
  assert.deepEqual(h.controller.snapshot().allowedModels, [ROUTE])
  assert.equal(h.controller.snapshot().dirty, false)
  assert.equal(h.limits.calls.length, 0)
  assert.equal(h.selection.calls.length, 0)
})

test('an invalid or blank numeric Stage is refused with zero patch and zero writes', async () => {
  const h = await harness()
  h.controller.setNumber('maxDepth', '2')
  const staged = structuredClone(h.controller.snapshot().limits.patch)
  for (const invalid of ['', '   ', '-1', '1.5', '1e3', '12garbage', '999999999999999999999']) {
    h.controller.setNumber('maxDepth', invalid)
    assert.deepEqual(h.controller.snapshot().limits.patch, staged, `${JSON.stringify(invalid)} must not change the staged patch`)
  }
  assert.equal(h.controller.numberIssue('maxDepth', ''), 'Value is required.')
  assert.match(h.controller.numberIssue('maxActiveSubagents', '0') ?? '', /safe integer from 1/u)
  assert.equal(h.controller.canSave(), true, 'the prior legal stage stays committable')
  h.controller.save()
  await latest(h)
  assert.deepEqual(h.limits.calls[0], {
    patch: { maxDepth: { kind: 'set', value: 2 } }, revision: 41, generation: HOST_A,
  })
  assert.equal(h.limits.calls.length, 1, 'the refused blank/invalid stages dispatched nothing')
})

test('Resetting the only allowed route while enabled blocks Save without a Host write', async () => {
  const h = await harness({ selection: ready<SubagentModelSelection>(HOST_A, 82,
    { enabled: true, allowedModels: [ROUTE] }, { enabled: true, allowedModels: [] }) })
  h.controller.reset('allowedModels')
  const taskCount = h.tasks.length
  h.controller.save()
  assert.equal(h.tasks.length, taskCount)
  assert.equal(h.limits.calls.length, 0)
  assert.equal(h.selection.calls.length, 0)
  assert.match(h.controller.snapshot().issues.allowedModels ?? '', /at least one/u)
  assert.equal(h.controller.snapshot().dirty, true)
})


test('a Host replacement during the first settlement preserves drafts and never sends Selection to Host B', async t => {
  const h = await harness()
  const first = held()
  t.onTestFinished(() => first.released.resolve())
  h.limits.plans.push({ hold: first, afterMutation: () => {
    h.limits.state = ready(HOST_B, 41, { maxDepth: 1, maxActiveSubagents: 8 }, { maxDepth: 1, maxActiveSubagents: 8 })
    h.selection.state = ready<SubagentModelSelection>(HOST_B, 82, { enabled: false, allowedModels: [ROUTE] }, { enabled: false, allowedModels: [ROUTE] })
  } })
  stageBoth(h)
  h.controller.save()
  await first.entered.promise
  assert.equal(h.selection.calls.length, 0)
  first.released.resolve()
  await latest(h)
  assert.equal(h.limits.calls.length, 1)
  assert.equal(h.selection.calls.length, 0)
  assert.equal(h.controller.snapshot().limits.status?.kind, 'unverified')
  assert.equal(h.controller.snapshot().selection.status?.kind, 'not-saved')
  assert.equal(h.controller.snapshot().limits.dirty, true)
  assert.equal(h.controller.snapshot().selection.dirty, true)
})

test('an accepted ACK without a readable readback is Unverified and a later Save cannot replay it', async () => {
  const h = await harness()
  h.limits.plans.push({ afterMutation: () => { h.limits.state = { kind: 'unreadable', reason: 'describe failed' } } })
  h.controller.setNumber('maxDepth', '2')
  h.controller.save()
  await latest(h)
  assert.equal(h.controller.snapshot().limits.status?.kind, 'unverified')
  assert.equal(h.controller.snapshot().limits.dirty, true)
  h.controller.save()
  await latest(h)
  assert.equal(h.limits.calls.length, 1)
})

test('a lost ACK cannot replay; failed refresh keeps ambiguity and successful refresh clears it', async () => {
  const h = await harness()
  h.limits.plans.push({ outcome: { kind: 'outcome-unconfirmed', reason: 'reply lost' }, apply: true })
  h.controller.setNumber('maxDepth', '5')
  h.controller.save()
  await latest(h)
  assert.equal(h.controller.snapshot().limits.status?.kind, 'outcome-unconfirmed')
  assert.equal(h.controller.snapshot().limits.dirty, true)
  assert.equal(h.controller.canSave(), false)
  const observed = h.limits.read()
  assert.equal(observed.kind, 'ready')
  if (observed.kind === 'ready') assert.equal(observed.effective.maxDepth, 5)
  h.controller.save()
  await latest(h)
  assert.equal(h.limits.calls.length, 1)
  h.limits.refresh = async () => { throw new Error('settings read lost') }
  assert.equal(h.controller.refresh(true), true)
  await latest(h, 'subagent settings refresh')
  const failed = h.controller.snapshot()
  assert.equal(failed.limits.status?.kind, 'outcome-unconfirmed', 'an unreadable refresh cannot clear an unproven write')
  assert.equal(failed.limits.dirty, true, 'the retained intent stays visible')
  assert.match(failed.notice ?? '', /Refresh failed/u)
  assert.match(failed.limits.status?.text ?? '', /reply lost/u)
  assert.equal(failed.selection.status?.kind, undefined, 'the clean sibling is not marked ambiguous')

  h.limits.refresh = async () => { h.limits.refreshCalls += 1 }
  assert.equal(h.controller.refresh(true), true)
  await latest(h, 'subagent settings refresh')
  const recovered = h.controller.snapshot()
  assert.equal(recovered.limits.status?.kind, undefined, 'a successful current read retires the old settlement')
  assert.equal(recovered.limits.dirty, false)
  assert.equal(recovered.dirty, false)
})

test('a definite stale section keeps a current sibling committable, while both stale offer no Save', async () => {
  const h = await harness()
  h.controller.setNumber('maxDepth', '2')
  h.controller.toggleEnabled()
  h.limits.state = ready(HOST_A, 42, { maxDepth: 1, maxActiveSubagents: 8 }, { maxDepth: 1, maxActiveSubagents: 8 })
  assert.equal(h.controller.canSave(), true, 'the current Selection section keeps its own Save')
  h.selection.state = ready<SubagentModelSelection>(HOST_A, 83, { enabled: false, allowedModels: [ROUTE] }, { enabled: false, allowedModels: [ROUTE] })
  assert.equal(h.controller.canSave(), false, 'two stale sections have no writable field to offer')
})

test('closing while Limits is held retires page publication and prevents the second section dispatch', async t => {
  const h = await harness()
  const first = held()
  t.onTestFinished(() => first.released.resolve())
  h.limits.plans.push({ hold: first })
  stageBoth(h)
  h.controller.save()
  await first.entered.promise
  h.controller.dispose()
  const renderCount = h.renders.count
  const changeCount = h.changes.count
  first.released.resolve()
  await latest(h)
  assert.equal(h.limits.calls.length, 1)
  assert.equal(h.selection.calls.length, 0)
  assert.equal(h.renders.count, renderCount)
  assert.equal(h.changes.count, changeCount)
  assert.deepEqual(h.errors, [])
})

test('dirty Refresh preserves the draft until an explicit discard refresh replaces it', async () => {
  const h = await harness()
  h.controller.setNumber('maxDepth', '3')
  const taskCount = h.tasks.length
  assert.equal(h.controller.refresh(), false)
  assert.equal(h.tasks.length, taskCount)
  assert.equal(h.limits.refreshCalls, 1)
  assert.equal(h.controller.snapshot().limits.dirty, true)
  assert.match(h.controller.snapshot().notice ?? '', /Unsaved changes retained/u)
  assert.equal(h.controller.refresh(true), true)
  assert.equal(h.controller.snapshot().loading, true)
  await latest(h, 'subagent settings refresh')
  assert.equal(h.limits.refreshCalls, 2)
  assert.equal(h.selection.refreshCalls, 2)
  assert.equal(h.controller.snapshot().depthText, '1')
  assert.equal(h.controller.snapshot().dirty, false)
})

test('discarding edits clears drafts without writing either namespace', async () => {
  const h = await harness()
  stageBoth(h)
  h.controller.discard()
  assert.equal(h.controller.snapshot().dirty, false)
  assert.equal(h.controller.snapshot().depthText, '1')
  assert.equal(h.controller.snapshot().enabled, false)
  assert.equal(h.limits.calls.length, 0)
  assert.equal(h.selection.calls.length, 0)
})

test('an unavailable Limits section leaves independently dirty Selection writable', async () => {
  const h = await harness({ limits: { kind: 'unavailable', reason: 'not mounted' } })
  h.controller.toggleEnabled()
  h.controller.save()
  await latest(h)
  assert.equal(h.limits.calls.length, 0)
  assert.equal(h.selection.calls.length, 1)
  assert.equal(h.controller.snapshot().selection.status?.kind, 'verified')
})

test('a Limits section lost during editing still dispatches the current Selection', async () => {
  const h = await harness()
  stageBoth(h)
  h.limits.state = { kind: 'unavailable', reason: 'Limits row removed while editing' }
  h.controller.save()
  await latest(h)
  assert.equal(h.limits.calls.length, 0, 'the removed Limits descriptor dispatches nothing')
  assert.equal(h.selection.calls.length, 1, 'the still-current Selection keeps its own dispatch')
  assert.equal(h.controller.snapshot().limits.status?.kind, 'not-saved')
  assert.equal(h.controller.snapshot().selection.status?.kind, 'verified')
  assert.equal(h.controller.snapshot().limits.dirty, true)
  assert.equal(h.controller.snapshot().selection.dirty, false)
  assert.deepEqual(h.errors, [])
})

test('a Selection section lost during editing still dispatches the current Limits', async () => {
  const h = await harness()
  stageBoth(h)
  h.selection.state = { kind: 'unavailable', reason: 'Selection row removed while editing' }
  h.controller.save()
  await latest(h)
  assert.equal(h.limits.calls.length, 1, 'the still-current Limits keeps its own dispatch')
  assert.equal(h.selection.calls.length, 0, 'the removed Selection descriptor dispatches nothing')
  assert.equal(h.controller.snapshot().limits.status?.kind, 'verified')
  assert.equal(h.controller.snapshot().selection.status?.kind, 'not-saved')
  assert.equal(h.controller.snapshot().limits.dirty, false)
  assert.equal(h.controller.snapshot().selection.dirty, true)
  assert.deepEqual(h.errors, [])
})

test('a stale Limits revision retains its draft while independent Selection saves at its own revision', async () => {
  const h = await harness()
  stageBoth(h)
  h.limits.state = ready(HOST_A, 42, { maxDepth: 1, maxActiveSubagents: 8 }, { maxDepth: 1, maxActiveSubagents: 8 })
  h.controller.save()
  await latest(h)
  assert.equal(h.limits.calls.length, 0)
  assert.equal(h.selection.calls.length, 1)
  assert.equal(h.selection.calls[0]?.revision, 82)
  assert.equal(h.controller.snapshot().limits.dirty, true)
  assert.equal(h.controller.snapshot().selection.dirty, false)
})

test('an accepted Reset verifies the new current descriptor and a repeated Reset uses its new revision', async () => {
  const oldBase = [{ provider: 'old-provider', model: 'old-model' }]
  const newBase = [{ provider: 'new-provider', model: 'new-model' }]
  const h = await harness({ selection: ready<SubagentModelSelection>(HOST_A, 82,
    { enabled: true, allowedModels: [ROUTE] }, { enabled: true, allowedModels: oldBase }) })
  h.selection.plans.push({ afterMutation: () => {
    h.selection.state = ready<SubagentModelSelection>(HOST_A, 83,
      { enabled: true, allowedModels: newBase }, { enabled: true, allowedModels: newBase })
  } })
  h.controller.reset('allowedModels')
  h.controller.save()
  await latest(h)
  assert.deepEqual(h.selection.calls[0], {
    patch: { allowedModels: { kind: 'reset' } }, revision: 82, generation: HOST_A,
  })
  assert.equal(h.controller.snapshot().selection.status?.kind, 'verified')
  assert.equal(h.controller.snapshot().selection.dirty, false)
  assert.deepEqual(h.controller.snapshot().allowedModels, newBase)
  h.controller.reset('allowedModels')
  h.controller.save()
  await latest(h)
  assert.equal(h.selection.calls.length, 2)
  assert.equal(h.selection.calls[1]?.revision, 83)
})

// ── FR5-B: the shared host numeric controller ─────────────────────────────

interface NumericCapSettings {
  readonly timeoutMs: number
  readonly maxOutputBytes: number
}

type NumericReady<T extends object> = Extract<SectionRead<T>, { kind: 'ready' }>

interface NumericRecordedMutation<T extends object> {
  readonly patch: SectionPatch<T>
  readonly revision: number
  readonly generation: object
  readonly base: NumericReady<T>
}

function numericFixture(options: { mutate?: (patch: SectionPatch<NumericCapSettings>) => Promise<SectionMutationOutcome> | SectionMutationOutcome } = {}) {
  const generation = {}
  let revision = 3
  let effective: NumericCapSettings = { timeoutMs: 60_000, maxOutputBytes: 64_000 }
  const inherited: NumericCapSettings = { timeoutMs: 120_000, maxOutputBytes: 64_000 }
  const mutations: NumericRecordedMutation<NumericCapSettings>[] = []
  let readFailure: string | undefined
  let refreshFailure: Error | undefined
  const port: HostNumericSettingsPort<NumericCapSettings> = {
    read: () => readFailure === undefined
      ? {
          kind: 'ready',
          generation,
          revision,
          effective: { ...effective },
          inherited: { ...inherited },
          overridden: {
            timeoutMs: effective.timeoutMs !== inherited.timeoutMs,
            maxOutputBytes: effective.maxOutputBytes !== inherited.maxOutputBytes,
          },
        }
      : { kind: 'unreadable', reason: readFailure },
    refresh: async () => {
      if (refreshFailure !== undefined) throw refreshFailure
    },
    mutate: async (patch, expectedRevision, expectedGeneration, base) => {
      mutations.push({ patch, revision: expectedRevision, generation: expectedGeneration, base })
      const outcome = options.mutate === undefined ? { kind: 'accepted' as const } : await options.mutate(patch)
      if (outcome.kind !== 'accepted') return outcome
      if (expectedRevision !== revision || expectedGeneration !== generation) return { kind: 'conflict', reason: 'revision changed' }
      const next = { ...effective }
      for (const field of ['timeoutMs', 'maxOutputBytes'] as const) {
        const edit = patch[field]
        if (edit === undefined) continue
        next[field] = edit.kind === 'reset' ? inherited[field] : edit.value
      }
      effective = next
      revision += 1
      return outcome
    },
  }
  return {
    port,
    mutations,
    get generation() { return generation },
    get revision() { return revision },
    get effective() { return effective },
    setReadFailure(reason: string | undefined) { readFailure = reason },
    failRefresh(error: Error | undefined) { refreshFailure = error },
    externalWrite(next: Partial<NumericCapSettings>) {
      effective = { ...effective, ...next }
      revision += 1
    },
  }
}

const NUMERIC_FIELDS: readonly HostNumericSettingsField<NumericCapSettings>[] = [
  { key: 'timeoutMs', label: 'Command timeout (ms)' },
  { key: 'maxOutputBytes', label: 'Output cap per stream (bytes)' },
]

function makeNumericController(
  state: ReturnType<typeof numericFixture>,
  options: { runOwned?: (label: string, task: () => Promise<void>) => void } = {},
) {
  let renders = 0
  const tasks: Promise<void>[] = []
  const controller = new HostNumericSettingsController<NumericCapSettings>({
    port: state.port,
    fields: NUMERIC_FIELDS,
    requestRender: () => { renders += 1 },
    runOwned: options.runOwned ?? ((_label, task) => { tasks.push(task()) }),
  })
  return { controller, renders: () => renders, settled: () => tasks.at(-1) }
}

test('start loads the current section and syncs both drafts from the effective values', async () => {
  const fixtureState = numericFixture()
  const { controller, settled } = makeNumericController(fixtureState)
  controller.start()
  await settled()
  const snapshot = controller.snapshot()
  assert.equal(snapshot.loading, false)
  assert.equal(snapshot.current, true)
  assert.equal(snapshot.dirty, false)
  assert.deepEqual(snapshot.texts, { timeoutMs: '60000', maxOutputBytes: '64000' })
  assert.deepEqual(snapshot.source.kind === 'ready' ? snapshot.source.overridden : undefined,
    { timeoutMs: true, maxOutputBytes: false })
  controller.dispose()
})

test('editing stages only; an explicit Reset is the ONE unset intent and stays dirty when effective matches inherited', async () => {
  const fixtureState = numericFixture()
  const { controller, settled } = makeNumericController(fixtureState)
  controller.start()
  await settled()

  controller.setNumber('timeoutMs', '30000')
  assert.equal(controller.snapshot().dirty, true)
  assert.deepEqual(controller.snapshot().dirtyFields, ['timeoutMs'], 'the dirty fields are the REAL patch keys')
  assert.equal(fixtureState.mutations.length, 0, 'editing never writes')

  controller.reset('maxOutputBytes')
  const snapshot = controller.snapshot()
  assert.deepEqual(snapshot.resetFields, ['maxOutputBytes'])
  assert.deepEqual(snapshot.dirtyFields, ['timeoutMs', 'maxOutputBytes'], 'set and reset are both real staged fields')
  assert.equal(controller.textOf('maxOutputBytes'), '')
  // A normal Stage equal to the served value removes ONLY that field's patch.
  controller.setNumber('maxOutputBytes', '64000')
  assert.deepEqual(controller.snapshot().dirtyFields, ['timeoutMs'])
  assert.deepEqual(controller.snapshot().resetFields, [])
  // An explicit Reset is an intent even when the effective value equals base.
  controller.discard()
  controller.reset('maxOutputBytes')
  assert.equal(controller.snapshot().dirty, true)
  assert.deepEqual(controller.snapshot().dirtyFields, ['maxOutputBytes'])
  controller.dispose()
})

test('Save dispatches one exact-revision mutation and verifies from the same-generation readback', async () => {
  const fixtureState = numericFixture()
  const { controller, settled } = makeNumericController(fixtureState)
  controller.start()
  await settled()
  controller.setNumber('timeoutMs', '45000')
  controller.setNumber('maxOutputBytes', '128000')
  controller.save()
  await settled()
  assert.equal(fixtureState.mutations.length, 1)
  assert.deepEqual(fixtureState.mutations[0]?.patch, {
    timeoutMs: { kind: 'set', value: 45_000 },
    maxOutputBytes: { kind: 'set', value: 128_000 },
  })
  assert.equal(fixtureState.mutations[0]?.revision, 3)
  assert.equal(fixtureState.mutations[0]?.generation, fixtureState.generation)
  assert.equal(fixtureState.mutations[0]?.base.revision, 3, 'the captured base fences the ACTIVE row')
  const snapshot = controller.snapshot()
  assert.equal(snapshot.saving, false)
  assert.equal(snapshot.dirty, false)
  assert.equal(snapshot.saved, true)
  assert.equal(snapshot.status?.kind, 'verified')
  assert.deepEqual(snapshot.dirtyFields, [], 'a verified save leaves no staged field')
  assert.deepEqual(snapshot.texts, { timeoutMs: '45000', maxOutputBytes: '128000' })
  assert.deepEqual(fixtureState.effective, { timeoutMs: 45_000, maxOutputBytes: 128_000 })
  controller.dispose()
})

test('a staged Reset dispatches the official unset and the next readback decides the shown value', async () => {
  const fixtureState = numericFixture()
  const { controller, settled } = makeNumericController(fixtureState)
  controller.start()
  await settled()
  controller.reset('timeoutMs')
  controller.save()
  await settled()
  assert.deepEqual(fixtureState.mutations[0]?.patch, { timeoutMs: { kind: 'reset' } })
  assert.equal(controller.snapshot().status?.kind, 'verified')
  // The host materialized its inherited value; the page shows the readback.
  assert.equal(controller.textOf('timeoutMs'), '120000')
  controller.dispose()
})

test('an invalid or blank draft is refused before dispatch and NEVER becomes an implicit Reset', async () => {
  const fixtureState = numericFixture()
  const { controller, settled } = makeNumericController(fixtureState)
  controller.start()
  await settled()
  for (const invalid of ['0', '-1', '1.5', '12garbage', 'NaN', 'Infinity']) {
    controller.setNumber('timeoutMs', invalid)
    controller.save()
    await settled()
    assert.equal(fixtureState.mutations.length, 0, `${JSON.stringify(invalid)} must never dispatch`)
    assert.match(controller.snapshot().issues.timeoutMs ?? '', /safe positive integer/u)
    assert.deepEqual(controller.snapshot().dirtyFields, ['timeoutMs'], 'the invalid draft is retained as a patch entry')
  }
  // A blank/whitespace-only field is an INVALID draft, never the official unset:
  // the unset has exactly one entry, the explicit Reset.
  for (const blank of ['', '   ']) {
    controller.setNumber('timeoutMs', blank)
    controller.save()
    await settled()
    assert.equal(fixtureState.mutations.length, 0, `${JSON.stringify(blank)} must never dispatch an unset`)
    assert.match(controller.snapshot().issues.timeoutMs ?? '', /required/u)
  }
  controller.reset('timeoutMs')
  assert.deepEqual(controller.snapshot().issues, {}, 'the explicit Reset carries no numeric issue')
  controller.save()
  await settled()
  assert.equal(fixtureState.mutations.length, 1)
  assert.deepEqual(fixtureState.mutations[0]?.patch, { timeoutMs: { kind: 'reset' } })
  controller.dispose()
})

test('an external revision change makes the captured page read-only until an explicit refresh', async () => {
  const fixtureState = numericFixture()
  const { controller, settled } = makeNumericController(fixtureState)
  controller.start()
  await settled()
  controller.setNumber('timeoutMs', '30000')
  fixtureState.externalWrite({ timeoutMs: 20_000 })
  const snapshot = controller.snapshot()
  assert.equal(snapshot.current, false)
  controller.setNumber('maxOutputBytes', '1000')
  assert.match(controller.snapshot().notice ?? '', /refresh before editing/u)
  controller.save()
  await settled()
  assert.equal(fixtureState.mutations.length, 0, 'a stale captured page never dispatches')
  assert.equal(controller.snapshot().status?.kind, 'not-saved')

  controller.discard()
  assert.equal(controller.refresh(), true)
  await settled()
  const refreshed = controller.snapshot()
  assert.equal(refreshed.current, true)
  assert.equal(refreshed.dirty, false)
  assert.equal(controller.textOf('timeoutMs'), '20000')
  controller.dispose()
})

test('a dirty refresh refuses until the explicit discard, and a refresh failure keeps the section read-only', async () => {
  const fixtureState = numericFixture()
  fixtureState.failRefresh(new Error('settings read lost'))
  const { controller, settled } = makeNumericController(fixtureState)
  controller.start()
  await settled()
  assert.match(controller.snapshot().notice ?? '', /Refresh failed/u)
  assert.equal(controller.snapshot().source.kind, 'ready')
  assert.equal(controller.snapshot().current, false, 'a failed refresh marks the captured read non-current')
  controller.setNumber('timeoutMs', '30000')
  assert.match(controller.snapshot().notice ?? '', /refresh before editing/u)

  fixtureState.failRefresh(undefined)
  controller.discard()
  assert.equal(controller.refresh(), true)
  await settled()
  assert.equal(controller.snapshot().current, true)
  controller.dispose()
})

test('refused and unconfirmed outcomes keep the draft and never claim Verified', async () => {
  for (const outcome of [
    { kind: 'rejected' as const, reason: 'the official validator refused the value' },
    { kind: 'outcome-unconfirmed' as const, reason: 'transport lost after dispatch' },
    { kind: 'conflict' as const, reason: 'revision changed' },
  ]) {
    const fixtureState = numericFixture({ mutate: () => outcome })
    const { controller, settled } = makeNumericController(fixtureState)
    controller.start()
    await settled()
    controller.setNumber('timeoutMs', '30000')
    controller.save()
    await settled()
    const snapshot = controller.snapshot()
    assert.notEqual(snapshot.status?.kind, 'verified')
    assert.equal(snapshot.dirty, true, `${outcome.kind}: the draft is retained`)
    assert.match(snapshot.status?.text ?? '', outcome.kind === 'outcome-unconfirmed'
      ? /transport lost after dispatch/u
      : outcome.kind === 'conflict' ? /revision changed/u : /official validator refused/u)
    controller.dispose()
  }
})

test('a disposed page never publishes a late settlement', async () => {
  const fixtureState = numericFixture()
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  fixtureState.port.mutate = async (patch, revision, generation, base) => {
    fixtureState.mutations.push({ patch, revision, generation, base })
    entered()
    await gate
    return { kind: 'accepted' }
  }
  const { controller, renders, settled } = makeNumericController(fixtureState)
  controller.start()
  await settled()
  controller.setNumber('timeoutMs', '30000')
  controller.save()
  await started
  const rendersBeforeDispose = renders()
  controller.dispose()
  release()
  await settled()
  assert.equal(renders(), rendersBeforeDispose, 'no repaint is published after dispose')
  controller.dispose()
})

test('the numeric controller treats the served Shell executor identity as currentness', async () => {
  interface ExecutorSection {
    readonly executor: 'bash' | 'pwsh'
    readonly timeoutMs: number
  }
  const generation = {}
  let revision = 1
  let effective: ExecutorSection = { executor: 'bash', timeoutMs: 60_000 }
  const mutations: Array<{ readonly patch: SectionPatch<ExecutorSection> }> = []
  const port: HostNumericSettingsPort<ExecutorSection> = {
    read: () => ({
      kind: 'ready', generation, revision,
      effective: { ...effective },
      inherited: { executor: 'bash', timeoutMs: 60_000 },
      overridden: { executor: false, timeoutMs: effective.timeoutMs !== 60_000 },
    }),
    refresh: async () => {},
    mutate: async (patch) => {
      mutations.push({ patch })
      return { kind: 'accepted' }
    },
  }
  const fields: readonly HostNumericSettingsField<ExecutorSection>[] = [
    { key: 'timeoutMs', label: 'Command timeout (ms)' },
  ]
  let taskResult: Promise<void> | undefined
  const settled = () => taskResult
  const controller = new HostNumericSettingsController<ExecutorSection>({
    port,
    fields,
    valueIdentity: value => value.executor,
    requestRender: () => {},
    runOwned: (_label, task) => { taskResult = task() },
  })
  controller.start()
  await settled()
  assert.equal(controller.snapshot().current, true)

  // The same Host generation/revision now serves the OTHER executor row. A
  // revision-only fence would let the stale bash page write pwsh's row.
  effective = { executor: 'pwsh', timeoutMs: 60_000 }
  assert.equal(controller.snapshot().current, false, 'the served row identity is part of the fence')
  controller.setNumber('timeoutMs', '2')
  assert.match(controller.snapshot().notice ?? '', /refresh before editing/u)
  controller.save()
  await settled()
  assert.equal(mutations.length, 0, 'the stale executor page never dispatches')
  controller.dispose()
})

test('the post-save readback must serve the SAME executor row, even when the caps agree', async () => {
  interface ShellSection {
    readonly executor: 'bash' | 'pwsh'
    readonly timeoutMs: number
    readonly maxOutputBytes: number
  }
  const generation = {}
  let revision = 1
  let serve: 'bash' | 'pwsh' = 'bash'
  let effective: ShellSection = { executor: 'bash', timeoutMs: 60_000, maxOutputBytes: 64_000 }
  const inherited: ShellSection = { executor: 'bash', timeoutMs: 60_000, maxOutputBytes: 64_000 }
  const mutations: { readonly patch: SectionPatch<ShellSection> }[] = []
  let afterAccept: (() => void) | undefined
  const port: HostNumericSettingsPort<ShellSection> = {
    read: () => ({
      kind: 'ready', generation, revision,
      effective: { ...effective, executor: serve },
      inherited: { ...inherited, executor: serve },
      overridden: {
        executor: false,
        timeoutMs: effective.timeoutMs !== inherited.timeoutMs,
        maxOutputBytes: effective.maxOutputBytes !== inherited.maxOutputBytes,
      },
    }),
    refresh: async () => {},
    mutate: async (patch, expectedRevision, expectedGeneration) => {
      mutations.push({ patch })
      if (expectedRevision !== revision || expectedGeneration !== generation) return { kind: 'conflict', reason: 'revision changed' }
      const next = { ...effective }
      for (const field of ['timeoutMs', 'maxOutputBytes'] as const) {
        const edit = patch[field]
        if (edit === undefined) continue
        next[field] = edit.kind === 'reset' ? inherited[field] : edit.value
      }
      effective = next
      revision += 1
      // The Host accepts the batch, then starts serving the OTHER executor row
      // with identical caps in the SAME generation.
      afterAccept?.()
      return { kind: 'accepted' }
    },
  }
  const fields: readonly HostNumericSettingsField<ShellSection>[] = [
    { key: 'timeoutMs', label: 'Command timeout (ms)' },
    { key: 'maxOutputBytes', label: 'Output cap per stream (bytes)' },
  ]
  let taskResult: Promise<void> | undefined
  const settled = () => taskResult
  const controller = new HostNumericSettingsController<ShellSection>({
    port,
    fields,
    valueIdentity: value => value.executor,
    requestRender: () => {},
    runOwned: (_label, task) => { taskResult = task() },
  })
  controller.start()
  await settled()

  // 1. A normal set: the accepted caps are applied, but the readback now serves
  //    pwsh. Same generation and the requested value are NOT a proof.
  controller.setNumber('timeoutMs', '45000')
  afterAccept = () => { serve = 'pwsh' }
  controller.save()
  await settled()
  let snapshot = controller.snapshot()
  assert.equal(mutations.length, 1)
  assert.equal(snapshot.status?.kind, 'unverified', 'a swapped served row is never Verified')
  assert.match(snapshot.status?.text ?? '', /different executor row/u)
  assert.equal(snapshot.dirty, true, 'the captured draft is retained')
  assert.deepEqual(snapshot.dirtyFields, ['timeoutMs'])
  assert.equal(snapshot.current, false, 'the captured row is no longer the served one')
  controller.save()
  await settled()
  assert.equal(mutations.length, 1, 'no blind replay after the unverified settlement')
  controller.dispose()

  // 2. The ALL-RESET negative: official unset values equal the inherited ones,
  //    so only the executor identity can distinguish the rows.
  serve = 'bash'
  effective = { executor: 'bash', timeoutMs: 90_000, maxOutputBytes: 10_000 }
  revision += 1
  const resetController = new HostNumericSettingsController<ShellSection>({
    port,
    fields,
    valueIdentity: value => value.executor,
    requestRender: () => {},
    runOwned: (_label, task) => { taskResult = task() },
  })
  resetController.start()
  await settled()
  resetController.reset('timeoutMs')
  resetController.reset('maxOutputBytes')
  afterAccept = () => { serve = 'pwsh' }
  resetController.save()
  await settled()
  snapshot = resetController.snapshot()
  assert.equal(mutations.length, 2)
  assert.deepEqual(mutations[1]?.patch, {
    timeoutMs: { kind: 'reset' },
    maxOutputBytes: { kind: 'reset' },
  })
  assert.equal(snapshot.status?.kind, 'unverified', 'an all-reset readback from another row is never Verified')
  assert.deepEqual(snapshot.dirtyFields, ['timeoutMs', 'maxOutputBytes'])
  resetController.dispose()

  // 3. Positive control: the SAME executor with a legitimately new revision is
  //    a real Verified settlement, and the next Save uses the new capture.
  serve = 'bash'
  revision += 1
  const positive = new HostNumericSettingsController<ShellSection>({
    port,
    fields,
    valueIdentity: value => value.executor,
    requestRender: () => {},
    runOwned: (_label, task) => { taskResult = task() },
  })
  positive.start()
  await settled()
  afterAccept = undefined
  positive.setNumber('timeoutMs', '12')
  positive.save()
  await settled()
  snapshot = positive.snapshot()
  assert.equal(snapshot.status?.kind, 'verified')
  assert.deepEqual(snapshot.dirtyFields, [])
  assert.equal(snapshot.current, true)
  positive.setNumber('timeoutMs', '13')
  positive.save()
  await settled()
  assert.equal(positive.snapshot().status?.kind, 'verified', 'the new capture settles at the advanced revision')
  assert.equal(mutations.length, 4)
  positive.dispose()
})

test('a definite rejection at an unchanged revision survives local discard as read-only', async () => {
  const h = await harness()
  h.limits.plans.push({ outcome: { kind: 'rejected', reason: 'the Host refused this exact revision' }, apply: false })
  h.controller.setNumber('maxDepth', '2')
  h.controller.save()
  await latest(h)
  assert.equal(h.controller.snapshot().limits.status?.kind, 'not-saved')
  assert.equal(h.controller.snapshot().limits.current, false, 'a definite rejection requires a new read')
  h.controller.discard()
  const afterDiscard = h.controller.snapshot()
  assert.equal(afterDiscard.dirty, false)
  assert.equal(afterDiscard.limits.current, false, 'discard cannot clear the refresh gate')
  assert.equal(afterDiscard.limits.status?.kind, 'not-saved', 'the historical settlement stays truthful')
  h.controller.setNumber('maxDepth', '3')
  assert.deepEqual(h.controller.snapshot().limits.patch, {})
  h.limits.state = ready(HOST_A, 42,
    { maxDepth: 1, maxActiveSubagents: 8 }, { maxDepth: 1, maxActiveSubagents: 8 })
  h.controller.refresh(true)
  await latest(h, 'subagent settings refresh')
  assert.equal(h.controller.snapshot().limits.current, true)
  h.controller.setNumber('maxDepth', '3')
  assert.deepEqual(h.controller.snapshot().limits.patch, { maxDepth: { kind: 'set', value: 3 } })
})

test('a failed definite refresh keeps a readable last-confirmed source, not the failed read', async () => {
  const h = await harness()
  h.limits.plans.push({ outcome: { kind: 'rejected', reason: 'refused' }, apply: false })
  h.controller.setNumber('maxDepth', '2')
  h.controller.save()
  await latest(h)
  h.controller.discard()
  h.limits.refresh = async () => { throw new Error('settings read lost') }
  h.limits.state = { kind: 'unavailable', reason: 'settings read lost' }
  assert.equal(h.controller.refresh(true), true)
  await latest(h, 'subagent settings refresh')
  const snapshot = h.controller.snapshot()
  assert.equal(snapshot.limits.source.kind, 'ready', 'the old ready facts remain readable')
  if (snapshot.limits.source.kind === 'ready') {
    assert.deepEqual(snapshot.limits.source.effective, { maxDepth: 1, maxActiveSubagents: 8 })
  }
  assert.equal(snapshot.limits.current, false)
  assert.equal(snapshot.limits.dirty, false)
  assert.equal(snapshot.limits.status?.kind, 'not-saved')
  h.controller.setNumber('maxDepth', '3')
  assert.deepEqual(h.controller.snapshot().limits.patch, {})
})

test('default model stages a set while selection is disabled and verifies the Host readback', async () => {
  const h = await harness()
  assert.equal(h.controller.snapshot().defaultModel, undefined)
  h.controller.setDefaultModel(ROUTE)
  const staged = h.controller.snapshot()
  assert.equal(staged.enabled, false, 'defaultModel does not depend on the enabled flag')
  assert.deepEqual(staged.defaultModel, ROUTE)
  assert.deepEqual(staged.selection.patch, { defaultModel: { kind: 'set', value: ROUTE } })
  assert.equal(staged.dirty, true)
  h.controller.save()
  await latest(h)
  assert.deepEqual(h.selection.calls[0], {
    patch: { defaultModel: { kind: 'set', value: ROUTE } }, revision: 82, generation: HOST_A,
  })
  const settled = h.controller.snapshot()
  assert.equal(settled.selection.status?.kind, 'verified')
  assert.deepEqual(settled.defaultModel, ROUTE)
  assert.equal(settled.dirty, false)
})

test('clearing default model stages the official unset and restores a deployment default', async () => {
  const base = { provider: 'base-provider', model: 'base-model' }
  const h = await harness({
    selection: ready<SubagentModelSelection>(HOST_A, 82,
      { enabled: false, allowedModels: [], defaultModel: base },
      { enabled: false, allowedModels: [], defaultModel: base }),
  })
  h.controller.setDefaultModel(undefined)
  assert.deepEqual(h.controller.snapshot().selection.patch, { defaultModel: { kind: 'reset' } })
  assert.deepEqual(h.controller.snapshot().defaultModel, base, 'reset follows the inherited layer')
  h.controller.save()
  await latest(h)
  assert.deepEqual(h.selection.calls[0], {
    patch: { defaultModel: { kind: 'reset' } }, revision: 82, generation: HOST_A,
  })
  const settled = h.controller.snapshot()
  assert.equal(settled.selection.status?.kind, 'verified')
  assert.deepEqual(settled.defaultModel, base, 'the deployment default is restored, never fabricated undefined')
  assert.equal(settled.dirty, false)
})

test('selecting the already effective default route clears the staged default patch', async () => {
  const h = await harness({
    selection: ready<SubagentModelSelection>(HOST_A, 82,
      { enabled: false, allowedModels: [], defaultModel: ROUTE },
      { enabled: false, allowedModels: [] }),
  })
  h.controller.setDefaultModel(ROUTE)
  assert.equal(h.controller.snapshot().dirty, false)
  assert.deepEqual(h.controller.snapshot().selection.patch, {})
  h.controller.setDefaultModel(undefined)
  h.controller.setDefaultModel(undefined)
  assert.deepEqual(h.controller.snapshot().selection.patch, { defaultModel: { kind: 'reset' } })
})

test('a replaced Host authority refuses a staged default model save before dispatch', async () => {
  const h = await harness()
  h.controller.setDefaultModel(ROUTE)
  h.selection.state = ready<SubagentModelSelection>(HOST_B, 83,
    { enabled: false, allowedModels: [] }, { enabled: false, allowedModels: [] })
  h.controller.save()
  await h.tasks[0]!.promise
  assert.equal(h.selection.calls.length, 0)
  assert.equal(h.controller.snapshot().saving, false)
  assert.equal(h.controller.snapshot().selection.status?.kind, undefined, 'a definite stale section never claims a write')
  assert.deepEqual(h.controller.snapshot().selection.patch, { defaultModel: { kind: 'set', value: ROUTE } })
})
