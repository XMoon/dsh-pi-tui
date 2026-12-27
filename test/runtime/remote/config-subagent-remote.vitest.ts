/** Adapter contract evidence over the production mirror; this fixture is not authenticated wire evidence. */
import assert from 'node:assert/strict'
import { test, onTestFinished } from 'vitest'
import {
  RemoteConfigPort,
  type RemoteConfigRuntimeSource,
  type RemoteSettingsPathOp,
} from '../../../src/runtime/remote/config-remote.ts'
import type { RemoteConnectionGeneration } from '../../../src/runtime/remote/session-reader-remote.ts'

const LIMITS_NS = 'subagent'
const SELECTION_NS = 'subagent-model-selection-settings'
const route = (provider: string, model: string) => ({ provider, model })

type Namespace = { ns: string; value?: unknown; base?: unknown; user?: unknown; revision?: number }

interface FixtureOptions {
  readonly namespaces?: readonly Namespace[]
  readonly mutateFailure?: { readonly code: string; readonly message: string }
  readonly applyBeforeFailure?: boolean
  readonly failDescribeAfterWrite?: boolean
  readonly initialDescribeFailure?: boolean
}

function makePort(options: FixtureOptions = {}) {
  let snapshot: RemoteConnectionGeneration | undefined = { id: 1 } as RemoteConnectionGeneration
  const generationListeners = new Set<() => void>()
  const namespaces: Namespace[] = [...structuredClone(options.namespaces ?? defaultNamespaces())]
  const calls: Array<{ ns: string; ops: readonly RemoteSettingsPathOp[]; revision: number | undefined }> = []
  let describeCalls = 0
  let failNextDescribe = options.initialDescribeFailure === true
  let holdNextMutation: { entered: () => void; released: Promise<void> } | undefined
  let holdNextDescribe: { entered: () => void; released: Promise<void> } | undefined

  const settings = {
    describe: async () => {
      describeCalls += 1
      if (holdNextDescribe !== undefined) {
        const held = holdNextDescribe
        holdNextDescribe = undefined
        held.entered()
        await held.released
      }
      if (failNextDescribe) {
        failNextDescribe = false
        return { ok: false as const, error: { code: 'gateway/internal', message: 'settings read lost' } }
      }
      return { ok: true as const, value: { writable: true, hasDocument: true, namespaces: structuredClone(namespaces) } }
    },
    update: async () => ({ ok: true as const, value: {} }),
    replace: async () => ({ ok: true as const, value: {} }),
    mutate: async (ns: string, ops: readonly RemoteSettingsPathOp[], revision: number | undefined) => {
      calls.push({ ns, ops: structuredClone(ops), revision })
      if (holdNextMutation !== undefined) {
        const held = holdNextMutation
        holdNextMutation = undefined
        held.entered()
        await held.released
      }
      const target = namespaces.find(item => item.ns === ns)
      if (target === undefined) return { ok: false as const, error: { code: 'settings/absent', message: 'no section' } }
      if (revision !== target.revision) {
        return { ok: false as const, error: { code: 'settings/conflict', message: 'revision changed since it was read' } }
      }
      if (options.mutateFailure !== undefined) {
        if (options.applyBeforeFailure === true) applyMutation(target, ops)
        return { ok: false as const, error: options.mutateFailure }
      }
      applyMutation(target, ops)
      if (options.failDescribeAfterWrite === true) failNextDescribe = true
      return { ok: true as const, value: {} }
    },
  }
  const remote = {
    settings,
    credentials: {
      describe: async () => ({ ok: true as const, value: {} }),
      set: async () => ({ ok: true as const, value: undefined }),
      unset: async () => ({ ok: true as const, value: undefined }),
    },
    commands: { execute: async () => ({ ok: true as const, value: undefined }) },
    permissionPresets: { catalog: async () => ({ ok: true as const, value: { options: [] } }) },
    agentPresets: { list: async () => ({ ok: true as const, value: { presets: [] } }) },
    llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
    $on: (_event: string, _listener: (...args: unknown[]) => void) => () => {},
  }
  const generation = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
  }
  const port = new RemoteConfigPort({ remote, connection: { generation } } as unknown as RemoteConfigRuntimeSource)
  onTestFinished(() => port.dispose())
  return {
    port,
    calls,
    get describeCalls() { return describeCalls },
    get generationIdentity() { return snapshot },
    get namespaces() { return namespaces },
    advanceGeneration() {
      snapshot = { id: 2 } as RemoteConnectionGeneration
      for (const listener of [...generationListeners]) listener()
    },
    disconnect() {
      snapshot = undefined
      for (const listener of [...generationListeners]) listener()
    },
    holdNextDescribe() {
      let enter!: () => void
      let release!: () => void
      const entered = new Promise<void>(resolve => { enter = resolve })
      const released = new Promise<void>(resolve => { release = resolve })
      onTestFinished(() => release())
      holdNextDescribe = { entered: enter, released }
      return { entered, release }
    },
    holdNextMutation() {
      let enter!: () => void
      let release!: () => void
      const entered = new Promise<void>(resolve => { enter = resolve })
      const released = new Promise<void>(resolve => { release = resolve })
      onTestFinished(() => release())
      holdNextMutation = { entered: enter, released }
      return { entered, release }
    },
  }
}

function defaultNamespaces(): Namespace[] {
  return [
    {
      ns: LIMITS_NS,
      base: { maxDepth: 1, maxActiveSubagents: 8 },
      user: { maxDepth: 0 },
      value: { maxDepth: 0, maxActiveSubagents: 8 },
      revision: 5,
    },
    {
      ns: SELECTION_NS,
      base: { enabled: false, allowedModels: [route('base', 'model')] },
      user: { enabled: true, allowedModels: [route('user', 'model')] },
      value: { enabled: true, allowedModels: [route('user', 'model')] },
      revision: 12,
    },
  ]
}

function applyMutation(target: Namespace, ops: readonly RemoteSettingsPathOp[]): void {
  const user = { ...(target.user as Record<string, unknown> | undefined) }
  const base = target.base as Record<string, unknown>
  for (const op of ops) {
    assert.equal(op.path.length, 1, 'the typed adapter only writes whole fields')
    const field = op.path[0]!
    if (op.op === 'set') user[field] = structuredClone(op.value)
    else if (Object.hasOwn(base, field)) user[field] = structuredClone(base[field])
    else Reflect.deleteProperty(user, field)
  }
  target.user = user
  target.value = { ...base, ...user }
  target.revision = (target.revision ?? 0) + 1
}

test('one shared mirror projects both official sections with inherited values and exact overrides', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  assert.equal(fixture.describeCalls, 1)
  const limits = fixture.port.subagentLimits.read()
  assert.equal(limits.kind, 'ready')
  if (limits.kind !== 'ready') return
  assert.equal(limits.generation, fixture.generationIdentity)
  assert.equal(limits.revision, 5)
  assert.deepEqual(limits.effective, { maxDepth: 0, maxActiveSubagents: 8 })
  assert.deepEqual(limits.inherited, { maxDepth: 1, maxActiveSubagents: 8 })
  assert.deepEqual(limits.overridden, { maxDepth: true, maxActiveSubagents: false })

  const selection = fixture.port.subagentModelSelection.read()
  assert.equal(selection.kind, 'ready')
  if (selection.kind !== 'ready') return
  assert.deepEqual(selection.overridden, { enabled: true, allowedModels: true, defaultModel: false })
})

test('model Reset sends one exact unset and preserves the sibling USER override', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const opened = fixture.port.subagentModelSelection.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return

  const result = await fixture.port.subagentModelSelection.mutate(
    { allowedModels: { kind: 'reset' } },
    opened.revision,
    opened.generation,
  )
  assert.deepEqual(result, { kind: 'accepted' })
  assert.deepEqual(fixture.calls, [{
    ns: SELECTION_NS,
    ops: [{ op: 'unset', path: ['allowedModels'] }],
    revision: 12,
  }])
  const readback = fixture.port.subagentModelSelection.read()
  assert.equal(readback.kind, 'ready')
  if (readback.kind !== 'ready') return
  assert.deepEqual(readback.effective, { enabled: true, allowedModels: [route('base', 'model')] })
  const user = fixture.namespaces.find(item => item.ns === SELECTION_NS)?.user as Record<string, unknown>
  assert.deepEqual(user.allowedModels, [route('base', 'model')])
  assert.equal(user.enabled, true)
})

test('limits map typed set and reset fields to one namespace CAS at the captured revision', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  assert.deepEqual(await fixture.port.subagentLimits.mutate({
    maxDepth: { kind: 'set', value: 0 },
    maxActiveSubagents: { kind: 'reset' },
  }, opened.revision, opened.generation), { kind: 'accepted' })
  assert.deepEqual(fixture.calls, [{
    ns: LIMITS_NS,
    ops: [
      { op: 'set', path: ['maxDepth'], value: 0 },
      { op: 'unset', path: ['maxActiveSubagents'] },
    ],
    revision: 5,
  }])
})

test('a mismatched captured revision conflicts before dispatch and a disconnected Host refuses writes', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  const stale = await fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 2 } },
    opened.revision + 1,
    opened.generation,
  )
  assert.equal(stale.kind, 'conflict')
  assert.equal(fixture.calls.length, 0)

  fixture.disconnect()
  assert.equal(fixture.port.subagentLimits.read().kind, 'unavailable')
  const disconnected = await fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 2 } },
    opened.revision,
    opened.generation,
  )
  assert.equal(disconnected.kind, 'rejected')
  assert.equal(fixture.calls.length, 0)
})

test('a Host replacement while a write waits in the shared queue blocks its stale dispatch', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const limits = fixture.port.subagentLimits.read()
  const selection = fixture.port.subagentModelSelection.read()
  assert.equal(limits.kind, 'ready')
  assert.equal(selection.kind, 'ready')
  if (limits.kind !== 'ready' || selection.kind !== 'ready') return

  const held = fixture.holdNextMutation()
  const first = fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 2 } }, limits.revision, limits.generation,
  )
  assert.equal(fixture.port.hasUnsettledWrites(), true)
  await held.entered
  const queued = fixture.port.subagentModelSelection.mutate(
    { enabled: { kind: 'set', value: false } }, selection.revision, selection.generation,
  )
  assert.equal(fixture.port.hasUnsettledWrites(), true)
  fixture.advanceGeneration()
  held.release()
  assert.deepEqual(await first, { kind: 'accepted' })
  assert.equal((await queued).kind, 'rejected')
  assert.equal(fixture.calls.length, 1)
  assert.equal(fixture.calls[0]?.ns, LIMITS_NS)
  assert.equal(fixture.port.hasUnsettledWrites(), false)
})

test('a queued edit conflicts after the earlier edit advances the same section revision', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  const held = fixture.holdNextMutation()
  const first = fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 2 } }, opened.revision, opened.generation,
  )
  await held.entered
  const queued = fixture.port.subagentLimits.mutate(
    { maxActiveSubagents: { kind: 'set', value: 3 } }, opened.revision, opened.generation,
  )
  held.release()
  assert.deepEqual(await first, { kind: 'accepted' })
  assert.equal((await queued).kind, 'conflict')
  assert.equal(fixture.calls.length, 1)
})

test('an external edit unseen by the mirror conflicts at the Host CAS', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  const host = fixture.namespaces.find(item => item.ns === LIMITS_NS)!
  host.revision = opened.revision + 1
  const outcome = await fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 2 } }, opened.revision, opened.generation,
  )
  assert.equal(outcome.kind, 'conflict')
  assert.equal(fixture.calls.length, 1)
  assert.equal(fixture.calls[0]?.revision, opened.revision)
  assert.equal((host.value as Record<string, unknown>).maxDepth, 0)
  assert.equal(fixture.port.subagentLimits.read().kind, 'ready')
})

test('an official settings/rejected failure after persistence stays outcome-unconfirmed', async () => {
  const fixture = makePort({
    mutateFailure: { code: 'settings/rejected', message: 'Loader failed after persistence' },
    applyBeforeFailure: true,
  })
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  const outcome = await fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 3 } }, opened.revision, opened.generation,
  )
  assert.equal(outcome.kind, 'outcome-unconfirmed')
  assert.equal(fixture.calls.length, 1)
  const readback = fixture.port.subagentLimits.read()
  assert.equal(readback.kind, 'ready')
  if (readback.kind === 'ready') assert.equal(readback.effective.maxDepth, 3)
})

test('a Gateway refusal proven before invocation is rejected rather than unconfirmed', async () => {
  const fixture = makePort({ mutateFailure: { code: 'gateway/arguments-invalid', message: 'arguments rejected' } })
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  const outcome = await fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 3 } }, opened.revision, opened.generation,
  )
  assert.equal(outcome.kind, 'rejected')
  assert.equal(fixture.calls.length, 1)
})

test('a post-dispatch failure remains outcome-unconfirmed even if its mutation may have landed', async () => {
  const fixture = makePort({
    mutateFailure: { code: 'gateway/internal', message: 'reply lost after settings dispatch' },
    applyBeforeFailure: true,
  })
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  const result = await fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 3 } }, opened.revision, opened.generation,
  )
  assert.equal(result.kind, 'outcome-unconfirmed')
  assert.equal(fixture.calls.length, 1)
  const readback = fixture.port.subagentLimits.read()
  assert.ok(readback.kind === 'ready')
  assert.equal(readback.effective.maxDepth, 3)
})

test('an acknowledged write keeps its accepted lifetime until the shared refresh settles', async () => {
  const fixture = makePort()
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  const held = fixture.holdNextDescribe()
  const saving = fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 4 } }, opened.revision, opened.generation,
  )
  await held.entered
  assert.equal(fixture.calls.length, 1)
  assert.equal(fixture.port.hasUnsettledWrites(), true)
  held.release()
  assert.deepEqual(await saving, { kind: 'accepted' })
  assert.equal(fixture.port.hasUnsettledWrites(), false)
})

test('section refresh reuses the shared describe and ACK is separate from readback verification', async () => {
  const fixture = makePort({ failDescribeAfterWrite: true })
  await fixture.port.describe()
  const opened = fixture.port.subagentLimits.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  assert.deepEqual(await fixture.port.subagentLimits.mutate(
    { maxDepth: { kind: 'set', value: 4 } }, opened.revision, opened.generation,
  ), { kind: 'accepted' })
  assert.equal(fixture.port.subagentLimits.read().kind, 'unreadable')
  const beforeRefresh = fixture.describeCalls
  await fixture.port.subagentLimits.refresh()
  assert.equal(fixture.describeCalls, beforeRefresh + 1)
  const readback = fixture.port.subagentLimits.read()
  assert.equal(readback.kind, 'ready')
  if (readback.kind === 'ready') assert.equal(readback.effective.maxDepth, 4)
})

test('a missing section and a malformed base remain distinct from readable defaults', async () => {
  const fixture = makePort({ namespaces: [{
    ns: LIMITS_NS,
    value: { maxDepth: 1, maxActiveSubagents: 8 },
    revision: 1,
  }] })
  assert.equal(fixture.port.subagentLimits.read().kind, 'unavailable')
  await fixture.port.describe()
  assert.equal(fixture.port.subagentLimits.read().kind, 'unreadable')
  assert.equal(fixture.port.subagentModelSelection.read().kind, 'unavailable')
})

test('an initial failed Settings describe is unreadable rather than an absent section', async () => {
  const fixture = makePort({ initialDescribeFailure: true })
  await assert.rejects(fixture.port.describe(), /settings read lost/u)
  assert.equal(fixture.port.subagentLimits.read().kind, 'unreadable')
  assert.equal(fixture.port.subagentModelSelection.read().kind, 'unreadable')
  assert.equal(fixture.calls.length, 0)
})

// ── FR5-B: Agent-loop, active-shell and session-log sections ──────────────

function defaultHostNamespaces(): Namespace[] {
  return [
    {
      ns: 'agent-loop',
      base: { maxParallelToolCalls: 10 },
      user: { maxParallelToolCalls: 2 },
      value: { maxParallelToolCalls: 2 },
      revision: 8,
    },
    {
      ns: 'bash-sandbox',
      base: { timeoutMs: 60_000, maxOutputBytes: 64_000 },
      user: { timeoutMs: 90_000 },
      value: { timeoutMs: 90_000, maxOutputBytes: 64_000 },
      revision: 11,
    },
    {
      ns: 'session-log-deepseek',
      base: { enabled: true },
      user: { enabled: false },
      value: { enabled: false },
      revision: 6,
    },
    {
      ns: 'action-cards',
      base: { enabled: true },
      user: { enabled: false },
      value: { enabled: false },
      revision: 9,
    },
    {
      ns: 'agent-team',
      base: { defaultEnabled: false },
      user: { defaultEnabled: true },
      value: { defaultEnabled: true },
      revision: 7,
    },
  ]
}

function makeHostPort(options: FixtureOptions = {}) {
  return makePort({ namespaces: defaultHostNamespaces(), ...options })
}

test('one mirror snapshot projects the Agent loop, active shell row and session log', async () => {
  const fixture = makeHostPort()
  await fixture.port.describe()
  assert.equal(fixture.describeCalls, 1)

  const loop = fixture.port.agentLoopSettings.read()
  assert.equal(loop.kind, 'ready')
  if (loop.kind !== 'ready') return
  assert.equal(loop.generation, fixture.generationIdentity)
  assert.equal(loop.revision, 8)
  assert.deepEqual(loop.effective, { maxParallelToolCalls: 2 })
  assert.deepEqual(loop.inherited, { maxParallelToolCalls: 10 })
  assert.deepEqual(loop.overridden, { maxParallelToolCalls: true })

  const shell = fixture.port.shellExecutionSettings.read()
  assert.equal(shell.kind, 'ready')
  if (shell.kind !== 'ready') return
  assert.deepEqual(shell.effective, { executor: 'bash', timeoutMs: 90_000, maxOutputBytes: 64_000 })
  assert.deepEqual(shell.inherited, { executor: 'bash', timeoutMs: 60_000, maxOutputBytes: 64_000 })

  const sessionLog = fixture.port.sessionLogUpload.read()
  assert.equal(sessionLog.kind, 'ready')
  if (sessionLog.kind !== 'ready') return
  assert.deepEqual(sessionLog.effective, { enabled: false })
  assert.deepEqual(sessionLog.inherited, { enabled: true })
})

test('the Remote shell read follows served-bound namespaces with pwsh precedence', async () => {
  const windows = makeHostPort({
    namespaces: [
      { ns: 'agent-loop', base: { maxParallelToolCalls: 10 }, value: { maxParallelToolCalls: 10 }, revision: 1 },
      { ns: 'pwsh-sandbox', base: { timeoutMs: 120_000, maxOutputBytes: 64_000 }, value: { timeoutMs: 120_000, maxOutputBytes: 64_000 }, revision: 2 },
    ],
  })
  await windows.port.describe()
  const pwsh = windows.port.shellExecutionSettings.read()
  assert.equal(pwsh.kind, 'ready')
  if (pwsh.kind === 'ready') assert.equal(pwsh.effective.executor, 'pwsh')

  const both = makeHostPort({
    namespaces: [
      { ns: 'bash-sandbox', base: { timeoutMs: 60_000, maxOutputBytes: 64_000 }, value: { timeoutMs: 60_000, maxOutputBytes: 64_000 }, revision: 1 },
      { ns: 'pwsh-sandbox', base: { timeoutMs: 120_000, maxOutputBytes: 64_000 }, value: { timeoutMs: 120_000, maxOutputBytes: 64_000 }, revision: 2 },
    ],
  })
  await both.port.describe()
  const preferred = both.port.shellExecutionSettings.read()
  assert.equal(preferred.kind, 'ready')
  if (preferred.kind === 'ready') {
    assert.equal(preferred.effective.executor, 'pwsh')
    assert.equal(preferred.effective.timeoutMs, 120_000)
  }

  const none = makeHostPort({ namespaces: [] })
  await none.port.describe()
  assert.equal(none.port.shellExecutionSettings.read().kind, 'unavailable')
  assert.equal(none.port.agentLoopSettings.read().kind, 'unavailable')
})

test('the two shell caps dispatch as ONE exact-revision mutation and Reset preserves the sibling cap', async () => {
  const fixture = makeHostPort()
  await fixture.port.describe()
  const opened = fixture.port.shellExecutionSettings.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  const result = await fixture.port.shellExecutionSettings.mutate({
    timeoutMs: { kind: 'set', value: 30_000 },
    maxOutputBytes: { kind: 'reset' },
  }, opened.revision, opened.generation, opened.effective.executor)
  assert.deepEqual(result, { kind: 'accepted' })
  assert.ok(fixture.calls.length === 1)
  assert.deepEqual(fixture.calls[0], {
    ns: 'bash-sandbox',
    ops: [
      { op: 'set', path: ['timeoutMs'], value: 30_000 },
      { op: 'unset', path: ['maxOutputBytes'] },
    ],
    revision: 11,
  })
  const readback = fixture.port.shellExecutionSettings.read()
  assert.equal(readback.kind, 'ready')
  if (readback.kind !== 'ready') return
  assert.deepEqual(readback.effective, { executor: 'bash', timeoutMs: 30_000, maxOutputBytes: 64_000 })
})

test('a same-generation/same-revision served-row switch rejects the stale remote shell page', async () => {
  const fixture = makeHostPort({ namespaces: [
    { ns: 'bash-sandbox', base: { timeoutMs: 60_000, maxOutputBytes: 64_000 }, value: { timeoutMs: 90_000, maxOutputBytes: 64_000 }, revision: 7 },
  ] })
  await fixture.port.describe()
  const opened = fixture.port.shellExecutionSettings.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  fixture.namespaces.length = 0
  fixture.namespaces.push({
    ns: 'pwsh-sandbox', base: { timeoutMs: 120_000, maxOutputBytes: 64_000 },
    value: { timeoutMs: 120_000, maxOutputBytes: 64_000 }, revision: opened.revision,
  })
  await fixture.port.describe()
  const switched = fixture.port.shellExecutionSettings.read()
  assert.equal(switched.kind, 'ready')
  if (switched.kind !== 'ready') return
  assert.equal(switched.effective.executor, 'pwsh')
  assert.equal(switched.generation, opened.generation)
  const result = await fixture.port.shellExecutionSettings.mutate(
    { timeoutMs: { kind: 'set', value: 1 } }, opened.revision, opened.generation, opened.effective.executor,
  )
  assert.equal(result.kind, 'rejected')
  assert.equal(fixture.calls.length, 0, 'the stale bash page never dispatches to pwsh')
})

test('session log false is a real value; Reset sends the official unset and may read back On', async () => {
  const fixture = makeHostPort()
  await fixture.port.describe()
  const opened = fixture.port.sessionLogUpload.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  assert.deepEqual(await fixture.port.sessionLogUpload.mutate({ enabled: { kind: 'set', value: true } }, opened.revision, opened.generation), { kind: 'accepted' })
  assert.deepEqual(fixture.calls[0]?.ops, [{ op: 'set', path: ['enabled'], value: true }])

  const afterOn = fixture.port.sessionLogUpload.read()
  assert.equal(afterOn.kind, 'ready')
  if (afterOn.kind !== 'ready') return
  assert.deepEqual(await fixture.port.sessionLogUpload.mutate({ enabled: { kind: 'reset' } }, afterOn.revision, afterOn.generation), { kind: 'accepted' })
  assert.deepEqual(fixture.calls[1]?.ops, [{ op: 'unset', path: ['enabled'] }])
  const readback = fixture.port.sessionLogUpload.read()
  assert.equal(readback.kind, 'ready')
  if (readback.kind !== 'ready') return
  assert.equal(readback.effective.enabled, true, 'the official readback may return On after Reset')
})

test('Action Cards projects the Host switch and confirms its revision-checked write from a same-generation readback', async () => {
  const fixture = makeHostPort()
  await fixture.port.describe()
  const opened = fixture.port.actionCards.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  assert.equal(opened.generation, fixture.generationIdentity)
  assert.equal(opened.revision, 9)
  assert.deepEqual(opened.effective, { enabled: false })
  assert.deepEqual(opened.inherited, { enabled: true })
  assert.deepEqual(opened.overridden, { enabled: true })

  assert.deepEqual(
    await fixture.port.actionCards.setEnabled(true, opened.revision, opened.generation),
    { kind: 'accepted' },
  )
  assert.equal(fixture.calls.length, 1)
  assert.deepEqual(fixture.calls[0], {
    ns: 'action-cards',
    ops: [{ op: 'set', path: ['enabled'], value: true }],
    revision: 9,
  })
  const readback = fixture.port.actionCards.read()
  assert.equal(readback.kind, 'ready')
  if (readback.kind !== 'ready') return
  assert.equal(readback.generation, opened.generation)
  assert.equal(readback.revision, 10)
  assert.deepEqual(readback.effective, { enabled: true })
  assert.deepEqual(readback.inherited, { enabled: true })
  assert.deepEqual(readback.overridden, { enabled: false })
})

test('Action Cards refuses a moved revision or replaced Host generation before dispatch and stays unchanged', async () => {
  const fixture = makeHostPort()
  await fixture.port.describe()
  const opened = fixture.port.actionCards.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return

  const movedRevision = await fixture.port.actionCards.setEnabled(true, opened.revision + 1, opened.generation)
  assert.equal(movedRevision.kind, 'conflict')
  assert.equal(fixture.calls.length, 0)

  fixture.advanceGeneration()
  const replaced = await fixture.port.actionCards.setEnabled(true, opened.revision, opened.generation)
  assert.equal(replaced.kind, 'rejected')
  assert.equal(fixture.calls.length, 0)

  await fixture.port.describe()
  const current = fixture.port.actionCards.read()
  assert.equal(current.kind, 'ready')
  if (current.kind !== 'ready') return
  assert.notEqual(current.generation, opened.generation)
  assert.equal(current.revision, 9)
  assert.deepEqual(current.effective, { enabled: false })
})

test('Action Cards reports an absent Host section as unavailable and follows an explicit refresh once mounted', async () => {
  const fixture = makeHostPort({ namespaces: [] })
  await fixture.port.describe()
  assert.deepEqual(fixture.port.actionCards.read(), {
    kind: 'unavailable',
    reason: 'the official Host settings section is not mounted',
  })

  fixture.namespaces.push({
    ns: 'action-cards',
    base: { enabled: true },
    user: { enabled: true },
    value: { enabled: true },
    revision: 4,
  })
  await fixture.port.describe()
  const mounted = fixture.port.actionCards.read()
  assert.equal(mounted.kind, 'ready')
  if (mounted.kind !== 'ready') return
  assert.equal(mounted.revision, 4)
  assert.deepEqual(mounted.effective, { enabled: true })

  fixture.namespaces.find(item => item.ns === 'action-cards')!.revision = 5
  fixture.namespaces.find(item => item.ns === 'action-cards')!.value = { enabled: false }
  await fixture.port.describe()
  const refreshed = fixture.port.actionCards.read()
  assert.equal(refreshed.kind, 'ready')
  if (refreshed.kind === 'ready') assert.deepEqual(refreshed.effective, { enabled: false })
})

test('Agent Team default projects the Host switch and confirms its revision-checked write from a same-generation readback', async () => {
  const fixture = makeHostPort()
  await fixture.port.describe()
  const opened = fixture.port.teamDefault.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  assert.equal(opened.generation, fixture.generationIdentity)
  assert.equal(opened.revision, 7)
  assert.deepEqual(opened.effective, { defaultEnabled: true })
  assert.deepEqual(opened.inherited, { defaultEnabled: false })
  assert.deepEqual(opened.overridden, { defaultEnabled: true })

  assert.deepEqual(
    await fixture.port.teamDefault.setDefaultEnabled(false, opened.revision, opened.generation),
    { kind: 'accepted' },
  )
  assert.equal(fixture.calls.length, 1)
  assert.deepEqual(fixture.calls[0], {
    ns: 'agent-team',
    ops: [{ op: 'set', path: ['defaultEnabled'], value: false }],
    revision: 7,
  })
  const afterOff = fixture.port.teamDefault.read()
  assert.equal(afterOff.kind, 'ready')
  if (afterOff.kind !== 'ready') return
  assert.equal(afterOff.generation, opened.generation)
  assert.equal(afterOff.revision, 8)
  assert.deepEqual(afterOff.effective, { defaultEnabled: false })
  assert.deepEqual(afterOff.inherited, { defaultEnabled: false })
  assert.deepEqual(afterOff.overridden, { defaultEnabled: false })

  assert.deepEqual(
    await fixture.port.teamDefault.setDefaultEnabled(true, afterOff.revision, afterOff.generation),
    { kind: 'accepted' },
  )
  const afterOn = fixture.port.teamDefault.read()
  assert.equal(afterOn.kind, 'ready')
  if (afterOn.kind === 'ready') assert.deepEqual(afterOn.effective, { defaultEnabled: true })
})

test('Agent Team default refuses a moved revision or replaced Host generation before dispatch and stays unchanged', async () => {
  const fixture = makeHostPort()
  await fixture.port.describe()
  const opened = fixture.port.teamDefault.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return

  const movedRevision = await fixture.port.teamDefault.setDefaultEnabled(false, opened.revision + 1, opened.generation)
  assert.equal(movedRevision.kind, 'conflict')
  assert.equal(fixture.calls.length, 0)

  fixture.advanceGeneration()
  const replaced = await fixture.port.teamDefault.setDefaultEnabled(false, opened.revision, opened.generation)
  assert.equal(replaced.kind, 'rejected')
  assert.equal(fixture.calls.length, 0)

  await fixture.port.describe()
  const current = fixture.port.teamDefault.read()
  assert.equal(current.kind, 'ready')
  if (current.kind !== 'ready') return
  assert.notEqual(current.generation, opened.generation)
  assert.equal(current.revision, 7)
  assert.deepEqual(current.effective, { defaultEnabled: true })
})

test('Agent Team default reports a non-boolean value unreadable and an absent section unavailable', async () => {
  for (const malformed of [{ defaultEnabled: 'yes' }, {}, { defaultEnabled: 1 }]) {
    const fixture = makeHostPort({ namespaces: [{
      ns: 'agent-team',
      base: { defaultEnabled: false },
      value: malformed,
      revision: 1,
    }] })
    await fixture.port.describe()
    assert.equal(fixture.port.teamDefault.read().kind, 'unreadable',
      `malformed defaultEnabled ${JSON.stringify(malformed)} must fail closed`)
  }
  const absent = makeHostPort({ namespaces: [] })
  await absent.port.describe()
  assert.deepEqual(absent.port.teamDefault.read(), {
    kind: 'unavailable',
    reason: 'the official Host settings section is not mounted',
  })
})

test('defaultModel projects independently of enabled, sets exact routes, and reset sends unset', async () => {
  const baseDefault = route('base-provider', 'base-model')
  const userDefault = route('user-provider', 'user-model')
  const fixture = makePort({
    namespaces: [{
      ns: LIMITS_NS,
      base: { maxDepth: 1, maxActiveSubagents: 8 },
      user: {},
      value: { maxDepth: 1, maxActiveSubagents: 8 },
      revision: 5,
    }, {
      ns: SELECTION_NS,
      base: { enabled: false, allowedModels: [], defaultModel: baseDefault },
      user: { enabled: false, allowedModels: [], defaultModel: userDefault },
      value: { enabled: false, allowedModels: [], defaultModel: userDefault },
      revision: 12,
    }],
  })
  await fixture.port.describe()
  const opened = fixture.port.subagentModelSelection.read()
  assert.equal(opened.kind, 'ready')
  if (opened.kind !== 'ready') return
  assert.deepEqual(opened.effective.defaultModel, userDefault)
  assert.deepEqual(opened.inherited.defaultModel, baseDefault)
  assert.equal(opened.overridden.defaultModel, true)
  assert.equal(opened.effective.enabled, false)

  const next = route('next-provider', 'next-model')
  assert.deepEqual(await fixture.port.subagentModelSelection.mutate(
    { defaultModel: { kind: 'set', value: next } }, opened.revision, opened.generation,
  ), { kind: 'accepted' })
  assert.deepEqual(fixture.calls.at(-1), {
    ns: SELECTION_NS,
    ops: [{ op: 'set', path: ['defaultModel'], value: next }],
    revision: 12,
  })
  const afterSet = fixture.port.subagentModelSelection.read()
  assert.equal(afterSet.kind, 'ready')
  if (afterSet.kind !== 'ready') return
  assert.deepEqual(afterSet.effective.defaultModel, next)

  assert.deepEqual(await fixture.port.subagentModelSelection.mutate(
    { defaultModel: { kind: 'reset' } }, afterSet.revision, afterSet.generation,
  ), { kind: 'accepted' })
  assert.deepEqual(fixture.calls.at(-1), {
    ns: SELECTION_NS,
    ops: [{ op: 'unset', path: ['defaultModel'] }],
    revision: 13,
  })
  const afterReset = fixture.port.subagentModelSelection.read()
  assert.equal(afterReset.kind, 'ready')
  if (afterReset.kind === 'ready') {
    assert.deepEqual(afterReset.effective.defaultModel, baseDefault, 'unset restores the inherited deployment route')
    assert.equal(afterReset.overridden.defaultModel, false)
  }
})

test('a malformed defaultModel makes the selection section unreadable instead of silently inheriting', async () => {
  for (const malformed of [{ provider: 'p' }, { provider: '', model: 'm' }, { provider: 'p', model: 7 }, 'bad']) {
    const fixture = makePort({
      namespaces: [{
        ns: LIMITS_NS,
        base: { maxDepth: 1, maxActiveSubagents: 8 },
        user: {},
        value: { maxDepth: 1, maxActiveSubagents: 8 },
        revision: 5,
      }, {
        ns: SELECTION_NS,
        base: { enabled: false, allowedModels: [] },
        user: { defaultModel: malformed },
        value: { enabled: false, allowedModels: [], defaultModel: malformed },
        revision: 12,
      }],
    })
    await fixture.port.describe()
    assert.equal(fixture.port.subagentModelSelection.read().kind, 'unreadable',
      `malformed defaultModel ${JSON.stringify(malformed)} must fail closed`)
  }
})
