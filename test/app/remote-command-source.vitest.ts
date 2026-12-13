import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createRemoteCommandSource } from '../../src/app/remote/command-source.ts'
import { composeRemoteSurfaceCatalog } from '../../src/app/command/surface.ts'
import { CatalogRefreshCoordinator } from '../../src/app/command/catalog-refresh.ts'
import type { SurfaceCatalogSnapshot } from '../../src/domain/catalog/surface.ts'
import { SupersededReadError } from '../../src/runtime/read-error.ts'
import { createObservableGenerationHarness } from '../support/remote-generation.ts'

test('the transport admission pins exact Connection and same-id binding; generation notifications retain identity', () => {
  const initial = { id: 1 }
  const generation = createObservableGenerationHarness(initial)
  const original = { session: {} }
  let binding = original
  const source = createRemoteCommandSource({
    authority: {
      commands: { list: async () => ({ ok: true, value: [] }) },
      skills: { list: async () => ({ ok: true, value: { skills: [] } }) },
    },
    generation: generation.source,
    bindings: { binding: () => binding },
  })
  const token = source.captureTransportToken('session-a')
  assert.equal(source.connectionGeneration(), initial)
  assert.equal(source.isTransportTokenCurrent('session-a', token), true)
  binding = { session: {} }
  assert.equal(source.isTransportTokenCurrent('session-a', token), false)
  binding = original
  const next = { id: 1 }
  const observed: unknown[] = []
  const unsubscribe = source.subscribeConnectionGeneration(() => observed.push(source.connectionGeneration()))
  generation.set(next)
  assert.equal(source.connectionGeneration(), next)
  assert.equal(source.isTransportTokenCurrent('session-a', token), false)
  assert.equal(source.isTransportTokenCurrent('session-a', undefined), false)
  assert.deepEqual(observed, [next])
  assert.equal(observed[0], next)
  unsubscribe()
  generation.set({ id: 3 })
  assert.equal(observed.length, 1)
})

test('a live catalog read retains last-good failed fields, adopts successful fields, and accepts a genuinely empty catalog', async () => {
  const generation = createObservableGenerationHarness()
  const binding = { session: {} }
  let command = 'initial-host'
  let skill: string | undefined = 'initial-skill'
  let commandsFail = false
  const source = createRemoteCommandSource({
    authority: {
      commands: {
        list: async () => commandsFail
          ? { ok: false, error: new Error('commands/list exploded') }
          : { ok: true, value: [{ name: command, description: command }] },
      },
      skills: { list: async () => ({ ok: true, value: { skills: [] } }) },
    },
    generation: generation.source,
    bindings: { binding: () => binding },
  })
  const installed: SurfaceCatalogSnapshot[] = []
  const coordinator = new CatalogRefreshCoordinator({
    readAgent: (_target, signal) => composeRemoteSurfaceCatalog({
      source,
      listHumanSkills: async () => skill === undefined ? undefined : {
        skills: skill === '' ? [] : [{ name: skill, description: skill, modelInvocable: true }],
        complete: true,
      },
      sessionId: 'session-a',
      signal,
    }),
    readStanding: async () => { throw new Error('unused') },
    installSnapshot: snapshot => installed.push(snapshot),
    enterCatalogTransition: () => {},
  }, new AbortController().signal, { info() {}, warn() {}, error() {}, debug() {}, dispose() {} })
  const target = { kind: 'agent' as const, key: 1 }
  const refresh = async (source: 'live-session' | 'reload') => {
    const outcome = await coordinator.refresh({ source, target, agent: {} })
    assert.equal(outcome.kind, 'applied')
    assert.equal(installed.at(-1), outcome.snapshot)
    return outcome.snapshot
  }

  const first = await refresh('live-session')
  assert.deepEqual(first.commands.map(row => row.name), ['initial-host'])
  assert.deepEqual(first.skills.map(row => row.name), ['initial-skill'])
  assert.deepEqual(first.issues, [])

  commandsFail = true
  skill = 'fresh-skill'
  const second = await refresh('reload')
  assert.deepEqual(second.commands.map(row => row.name), ['initial-host'])
  assert.deepEqual(second.skills.map(row => row.name), ['fresh-skill'])
  assert.deepEqual(second.issues.map(issue => issue.provider), ['commands'])

  commandsFail = false
  command = 'fresh-host'
  skill = undefined
  const third = await refresh('reload')
  assert.deepEqual(third.commands.map(row => row.name), ['fresh-host'])
  assert.deepEqual(third.skills.map(row => row.name), ['fresh-skill'])
  assert.deepEqual(third.issues.map(issue => issue.provider), ['skills'])

  skill = ''
  const fourth = await refresh('reload')
  assert.deepEqual(fourth.commands.map(row => row.name), ['fresh-host'])
  assert.deepEqual(fourth.skills, [])
  assert.deepEqual(fourth.issues, [])
  assert.equal(installed.length, 4)
  coordinator.dispose()
})

test('catalog composition refuses an old binding when the other provider settles after replacement', async () => {
  const generation = createObservableGenerationHarness()
  let binding = { session: {} }
  const skills = Promise.withResolvers<{ skills: []; complete: true }>()
  const commandsReached = Promise.withResolvers<void>()
  const source = createRemoteCommandSource({
    authority: {
      commands: { list: async () => { commandsReached.resolve(); return { ok: true, value: [{ name: 'old', description: 'old' }] } } },
      skills: { list: async () => ({ ok: true, value: { skills: [] } }) },
    },
    generation: generation.source,
    bindings: { binding: () => binding },
  })
  const pending = composeRemoteSurfaceCatalog({
    source,
    listHumanSkills: () => skills.promise,
    sessionId: 'session-a',
    signal: new AbortController().signal,
  })
  const refusal = assert.rejects(pending, SupersededReadError)
  await commandsReached.promise
  // Let the command provider finish before the binding changes while skills
  // remains held. Only the combined-settlement fence can reject that cut.
  await new Promise<void>(resolve => setImmediate(resolve))
  binding = { session: {} }
  skills.resolve({ skills: [], complete: true })
  await refusal
})
