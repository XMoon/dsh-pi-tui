/** Direct model-selection adapter tests: the live Agent's own upstream
 *  `AgentModel` is the ONE read/write authority, and this adapter only
 *  normalizes reads, records durable selections through it, installs the
 *  official switch notice once, and owns the per-Agent admission window. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DirectModelSelectionOwner } from '../../src/runtime/direct/model-selection-direct.ts'

type Selection = { provider: string; model: string; reasoningEffort?: string }

/** One Agent whose `model` mimics the upstream `AgentModel`: `current()` answers
 *  the recorded/option route and `select()` is the durable append. */
function fakeAgent(events: readonly unknown[], header: unknown) {
  const appended: unknown[] = []
  const onCalls: string[] = []
  let recorded: Selection | undefined
  const optionsRoute = (): Selection | undefined => {
    const config = (header as { config?: Partial<Selection> } | undefined)?.config
    return typeof config?.provider === 'string' && typeof config.model === 'string'
      ? {
          provider: config.provider,
          model: config.model,
          ...config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort },
        }
      : undefined
  }
  const agent = {
    ctx: { on: (name: string) => { onCalls.push(name); return () => {} } },
    model: {
      current: () => recorded ?? optionsRoute(),
      select: (next: Selection) => {
        appended.push({ type: 'model/selection', data: next })
        recorded = next
      },
    },
    // The alpha.4 Session shape: the log is served through snapshot reads.
    session: {
      get seq() { return events.length },
      eventAt: (seq: number) => events[seq],
      snapshotEvents: () => events,
      requestHeader: () => header,
      append: (type: string, data: unknown) => { appended.push({ type, data }) },
    },
  }
  return { agent, appended, onCalls }
}

const request = (provider: string, model: string, reasoningEffort: string, adapterDefault = false) => ({
  type: 'request/header',
  data: {
    header: {
      config: { provider, model, reasoningEffort },
      ...(adapterDefault ? { adapterDefaults: { reasoningEffort: true } } : {}),
    },
  },
})

test('each Agent reads its own upstream selection', () => {
  const owner = new DirectModelSelectionOwner()
  const first = fakeAgent([request('provider-a', 'model-a', 'high')], {
    config: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
  })
  const second = fakeAgent([request('provider-b', 'model-b', 'max')], {
    config: { provider: 'provider-b', model: 'model-b', reasoningEffort: 'max' },
  })

  assert.deepEqual(owner.current(first.agent), { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })
  assert.deepEqual(owner.current(second.agent), { provider: 'provider-b', model: 'model-b', reasoningEffort: 'max' })
  owner.select(first.agent, { provider: 'p', model: 'm', reasoningEffort: 'max' })
  assert.deepEqual(owner.current(first.agent), { provider: 'p', model: 'm', reasoningEffort: 'max' })
  assert.deepEqual(owner.current(second.agent), { provider: 'provider-b', model: 'model-b', reasoningEffort: 'max' },
    'another Agent is untouched')
  assert.deepEqual(first.appended, [{ type: 'model/selection', data: { provider: 'p', model: 'm', reasoningEffort: 'max' } }])
  assert.deepEqual(second.appended, [])
})

test('an Agent with no recorded or option route reads undefined', () => {
  const owner = new DirectModelSelectionOwner()
  const empty = fakeAgent([], undefined)
  assert.equal(owner.current(empty.agent), undefined)
  assert.deepEqual(empty.appended, [])
})

test('select refuses an invalid selection before touching the Agent', () => {
  const owner = new DirectModelSelectionOwner()
  const { agent, appended } = fakeAgent([], undefined)
  assert.throws(() => owner.select(agent, { provider: '', model: 'm' } as Selection), /invalid model selection/)
  assert.deepEqual(appended, [], 'an invalid selection never reaches the Session log')
})

test('installForAgent installs the official switch notice exactly once per Agent', () => {
  const owner = new DirectModelSelectionOwner()
  const { agent, onCalls } = fakeAgent([], undefined)
  owner.installForAgent(agent as never)
  owner.installForAgent(agent as never)
  assert.deepEqual(onCalls, ['agent/pre-step'], 'the model-switch notice listener is installed once')
  const other = fakeAgent([], undefined)
  owner.installForAgent(other.agent as never)
  assert.deepEqual(other.onCalls, ['agent/pre-step'], 'each Agent gets its own listener')
})

test('serializeImageAdmission serializes per Agent and leaves another Agent independent', async () => {
  const owner = new DirectModelSelectionOwner()
  const first = fakeAgent([], undefined).agent
  const other = fakeAgent([], undefined).agent
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const one = owner.serializeImageAdmission(first, async () => { order.push('a1-start'); await gate; order.push('a1-end') })
  const two = owner.serializeImageAdmission(first, async () => { order.push('a2') })
  const three = owner.serializeImageAdmission(other, async () => { order.push('b1') })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ['a1-start', 'b1'], 'the same Agent queues; another Agent is independent')
  release()
  await Promise.all([one, two, three])
  assert.deepEqual(order, ['a1-start', 'b1', 'a1-end', 'a2'])
})

test('an image admission queued on the same Agent observes the earlier model selection commit', async () => {
  // The per-Agent window is shared: a model selection and an image-bearing
  // prompt admission cannot interleave, so the admission reads the committed
  // selection rather than a racing older choice.
  const owner = new DirectModelSelectionOwner()
  const { agent } = fakeAgent([], undefined)
  const observed: unknown[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const selection = owner.serializeImageAdmission(agent, async () => {
    await gate
    owner.select(agent, { provider: 'p', model: 'm' })
  })
  const admission = owner.serializeImageAdmission(agent, async () => { observed.push(owner.current(agent)) })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(observed, [], 'the admission waits behind the model-selection window')
  release()
  await Promise.all([selection, admission])
  assert.deepEqual(observed, [{ provider: 'p', model: 'm' }], 'the admission reads the committed selection')
})

/* ── the Direct-only durable projection read (T1/T2/T9) ───────────────────────
 *
 * The `dsh-base` + TUI profile does not compose the row that registers the
 * official `modelSelection` projection unit, so the reader answers from the exact
 * Session's own latest REQUEST HEADER. Owner-approved scope (2026-10-08): the
 * latest used route only — an unconsumed pending `model/selection` intent is
 * deliberately NOT reproduced, and the compat source scans no log.
 */

const selectionEvent = (provider: string, model: string, reasoningEffort?: string) => ({
  type: 'model/selection',
  data: { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
})

test('the durable projection reads only the exact Session request header, preserves raw effort, and ignores pending intent', () => {
  const owner = new DirectModelSelectionOwner()
  const cases = [
    { events: [request('p1', 'm1', 'high'), request('p2', 'm2', 'low'), selectionEvent('p3', 'pending', 'max')], expected: { provider: 'p2', model: 'm2', reasoningEffort: 'low' } },
    { events: [selectionEvent('p', 'm'), request('p', 'm', 'high', true)], expected: { provider: 'p', model: 'm', reasoningEffort: 'high' } },
    { events: [selectionEvent('p', 'pending', 'max')], expected: null },
    { events: [], expected: null },
  ]
  for (const { events, expected } of cases) {
    const last = events.findLast(event => event.type === 'request/header')
    const header = last === undefined ? undefined : (last.data as { header?: unknown }).header
    const { agent, appended, onCalls } = fakeAgent(events, header)
    let reads = 0
    const session = {
      ...agent.session,
      requestHeader: () => { reads += 1; return header },
      snapshotEvents: () => { throw new Error('obsolete log scan') },
      eventAt: () => { throw new Error('obsolete log scan') },
    }
    assert.deepEqual(owner.durableProjectionForSession(session), { lastUsed: expected, next: expected })
    assert.equal(reads, 1)
    assert.deepEqual(appended, [])
    assert.deepEqual(onCalls, [])
  }
})
