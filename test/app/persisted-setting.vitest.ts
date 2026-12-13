/**
 * Independent Client admission and final readback outcomes for persisted
 * extension settings. Actual ConfigEditor writes, effective/inherited/USER
 * values and JSON wire normalization are covered by
 * test/integration/extension-config-settings.vitest.ts.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  commitPersistedSetting,
  readPersistedSetting,
  resolvePersistedSettingOwner,
  type PersistedSettingRecord,
} from '../../src/app/client-extensions/persisted-setting.ts'
import type { ExtensionConfigRead, ExtensionConfigsConfig, SectionMutationOutcome } from '../../src/runtime/config-port.ts'
import type { ClientExtensionObservation } from '../../src/app/client-extensions/mount-owner.ts'

const record: PersistedSettingRecord = {
  id: 'p1',
  owner: '10:plugin-a',
  registrationToken: 3,
  mode: 'persisted',
  currentValue: 'alpha',
  persisted: {
    path: ['label'],
    choices: [
      { id: 'alpha', op: 'set', value: 'alpha' },
      { id: 'omega', op: 'set', value: 'omega' },
      { id: 'inherit', op: 'unset' },
    ],
  },
}

const owner = {
  packageName: '@r8-pr1-fixture/a',
  entryId: 'pi-tui-client-a',
  registrationToken: 3,
}
const observation: ClientExtensionObservation = { ...owner, phase: 'active' }
const generation = { host: 1 }
const ready: ExtensionConfigRead = {
  kind: 'ready',
  packageName: owner.packageName,
  generation,
  revision: 4,
  effective: { label: 'alpha' },
  inherited: { label: 'alpha' },
  user: {},
  userDataPresent: false,
}

// The port boundary supplies observations and dispatch outcomes only. It
// never implements the Host's mutation, merge, CAS or inheritance semantics.
function port(
  before: ExtensionConfigRead = ready,
  result: SectionMutationOutcome = { kind: 'accepted' },
  after: ExtensionConfigRead = before,
) {
  let writes = 0
  const config: ExtensionConfigsConfig = {
    read: () => writes === 0 ? before : after,
    refresh: async () => {},
    mutate: async () => {
      writes += 1
      return result
    },
  }
  return { config, writes: () => writes }
}

test('only a live owner with one ACTIVE Client entry is writable', () => {
  const ownerEntryIds = new Map([[record.owner, owner.entryId]])
  assert.deepEqual(resolvePersistedSettingOwner(record, ownerEntryIds, [observation]), {
    kind: 'ready',
    ...owner,
  })
  assert.equal(resolvePersistedSettingOwner(record, new Map(), [observation]).kind, 'unavailable')
  assert.equal(resolvePersistedSettingOwner(record, ownerEntryIds, [{ ...observation, phase: 'error' }]).kind, 'unavailable')
  assert.equal(resolvePersistedSettingOwner(record, ownerEntryIds, [observation, observation]).kind, 'unavailable')
  assert.equal(resolvePersistedSettingOwner({ ...record, mode: 'runtime', persisted: undefined }, ownerEntryIds, [observation]).kind, 'unavailable')
})

test('stale authority is not projected as a current setting', () => {
  const { config } = port({ kind: 'stale', reason: 'not current' })
  assert.deepEqual(readPersistedSetting(record, owner.packageName, config), {
    mode: 'stale', reason: 'not current',
  })
})

test('stale registration, unknown choice and obsolete authority do not dispatch', async () => {
  const h = port()
  const commit = (candidateId: string, revision = 4, capturedGeneration = generation, registrationToken = 3) =>
    commitPersistedSetting(record, { ...owner, registrationToken }, candidateId, h.config, revision, capturedGeneration)
  assert.equal((await commit('omega', 4, generation, 2)).outcome, 'not-saved')
  assert.equal((await commit('missing')).outcome, 'not-saved')
  assert.equal((await commit('omega', 3)).outcome, 'not-saved')
  assert.equal((await commit('omega', 4, { host: 2 })).outcome, 'not-saved')
  assert.equal(h.writes(), 0)
})

test('a port conflict and an unconfirmed mutation have distinct outcomes without retry', async () => {
  const conflict = port(ready, { kind: 'conflict', reason: 'revision changed' })
  assert.deepEqual(await commitPersistedSetting(record, owner, 'omega', conflict.config, 4, generation), {
    outcome: 'not-saved', reason: 'Host Config changed; refresh and review',
  })
  assert.equal(conflict.writes(), 1)

  const unconfirmed = port(ready, { kind: 'outcome-unconfirmed', reason: 'transport cancelled after dispatch' })
  assert.deepEqual(await commitPersistedSetting(record, owner, 'omega', unconfirmed.config, 4, generation), {
    outcome: 'indeterminate', reason: 'transport cancelled after dispatch',
  })
  assert.equal(unconfirmed.writes(), 1)
})

test('accepted mutation cannot verify a readback from a replaced Host generation', async () => {
  const h = port(ready, { kind: 'accepted' }, {
    ...ready, generation: { host: 2 }, revision: 5, effective: { label: 'omega' },
  })
  assert.deepEqual(await commitPersistedSetting(record, owner, 'omega', h.config, 4, generation), {
    outcome: 'indeterminate',
    reason: 'the Host authority changed before verification; refresh before trying again',
  })
  assert.equal(h.writes(), 1)
})

test('accepted mutation still needs a readable matching effective value', async () => {
  const unavailable = port(ready, { kind: 'accepted' }, { kind: 'stale', reason: 'readback unavailable' })
  assert.deepEqual(await commitPersistedSetting(record, owner, 'omega', unavailable.config, 4, generation), {
    outcome: 'unverified', reason: 'readback unavailable',
  })
  assert.equal(unavailable.writes(), 1)

  const masked = port(ready, { kind: 'accepted' }, {
    ...ready, revision: 5, effective: { label: 'gamma' }, user: { label: 'omega' }, userDataPresent: true,
  })
  assert.equal((await commitPersistedSetting(record, owner, 'omega', masked.config, 4, generation)).outcome, 'not-saved')
  assert.equal(masked.writes(), 1)
})
