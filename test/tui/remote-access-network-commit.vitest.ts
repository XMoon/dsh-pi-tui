/**
 * The network-preference write mapping of the Remote access page.
 *
 * `commitRemoteAccessNetwork` is the page-facing settlement vocabulary over
 * the ConfigPort's revision- and generation-checked `setNetwork` writer:
 * verified is earned only by an accepted write plus a same-authority readback
 * carrying exactly the requested four values; every other settlement stays
 * not-saved / unverified / indeterminate.
 *
 * @module @xmoon76/dsh-pi-tui/remote-access-network-commit.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  commitRemoteAccessNetwork,
  sameRemoteNetworkUpdate,
} from '../../src/tui/panels/remote-access-network-commit.ts'
import type {
  RemoteNetworkPreferenceUpdate,
  SectionMutationOutcome,
  WebStartupPreferenceState,
} from '../../src/runtime/config-port.ts'

const OLD: RemoteNetworkPreferenceUpdate = {
  bindHost: '127.0.0.1',
  port: 'auto',
  publicUrl: '',
  trustedHosts: [],
}

const NEXT: RemoteNetworkPreferenceUpdate = {
  bindHost: '192.168.1.5',
  port: 3081,
  publicUrl: 'https://proxy.example/ui/',
  trustedHosts: ['proxy.example'],
}

type Reply = (call: {
  readonly value: RemoteNetworkPreferenceUpdate
  readonly revision: number
  readonly generation: object
}) => Promise<SectionMutationOutcome>

function harness(options: {
  readonly reply?: Reply
} = {}) {
  const generation = {}
  let state: WebStartupPreferenceState = {
    autoStart: false,
    revision: 3,
    userOverridden: false,
    generation,
    network: {
      ...OLD,
      trustedHosts: [...OLD.trustedHosts],
      userOverridden: { bindHost: true, port: true, publicUrl: false, trustedHosts: false },
    },
  }
  const calls: { value: RemoteNetworkPreferenceUpdate; revision: number; generation: object }[] = []
  let readiness: 'ready' | 'stale' | 'unavailable' = 'ready'
  let reply: Reply | undefined = options.reply
  const setNetwork = async (
    value: RemoteNetworkPreferenceUpdate,
    revision: number,
    commitGeneration: object,
  ): Promise<SectionMutationOutcome> => {
    calls.push({ value, revision, generation: commitGeneration })
    if (reply !== undefined) return reply({ value, revision, generation: commitGeneration })
    if (!Object.is(commitGeneration, state.generation) || revision !== state.revision) {
      return { kind: 'conflict', reason: 'stale revision' }
    }
    state = {
      ...state,
      revision: state.revision + 1,
      network: {
        ...value,
        trustedHosts: [...value.trustedHosts],
        userOverridden: state.network?.userOverridden
          ?? { bindHost: true, port: true, publicUrl: true, trustedHosts: true },
      },
    }
    return { kind: 'accepted' }
  }
  return {
    generation,
    calls,
    get state(): WebStartupPreferenceState { return state },
    setState(next: WebStartupPreferenceState): void { state = next },
    setReply(next: Reply): void { reply = next },
    setReadiness(next: 'ready' | 'stale' | 'unavailable'): void { readiness = next },
    input: (
      update: RemoteNetworkPreferenceUpdate = NEXT,
      revision: number | undefined = 3,
      commitGeneration: object | undefined = generation,
    ) => ({
      configReadiness: () => readiness,
      readPreference: () => state,
      setNetwork,
      update,
      expectedRevision: revision,
      expectedGeneration: commitGeneration,
    }),
  }
}

test('verified is earned only by an accepted write plus a same-authority readback of all four values', async () => {
  const h = harness()
  const outcome = await commitRemoteAccessNetwork(h.input())
  assert.deepEqual(outcome, { outcome: 'verified' })
  assert.equal(h.calls.length, 1, 'exactly ONE setNetwork write')
  assert.deepEqual(h.calls[0]!.value, NEXT)
  assert.equal(h.calls[0]!.revision, 3)
  assert.equal(h.calls[0]!.generation, h.generation, 'the captured authority generation is submitted')
})

test('a stale revision or a replaced generation refuses before any dispatch', async () => {
  const stale = harness()
  const conflict = await commitRemoteAccessNetwork(stale.input(NEXT, 2, stale.generation))
  assert.equal(conflict.outcome, 'not-saved')
  assert.equal(stale.calls.length, 0, 'no setNetwork call for a read revision mismatch')

  const replaced = harness()
  const refused = await commitRemoteAccessNetwork(replaced.input(NEXT, 3, {}))
  assert.equal(refused.outcome, 'not-saved')
  assert.equal(replaced.calls.length, 0, 'no setNetwork call for a replaced authority generation')

  const unready = harness()
  unready.setReadiness('stale')
  const notReady = await commitRemoteAccessNetwork(unready.input())
  assert.equal(notReady.outcome, 'not-saved')
  assert.equal(unready.calls.length, 0)
})

test('conflict and rejected are not-saved; outcome-unconfirmed and a throw are indeterminate', async () => {
  for (const reply of [
    { kind: 'conflict' as const, reason: 'stale revision' },
    { kind: 'rejected' as const, reason: 'the Host refused it' },
  ]) {
    const h = harness({ reply: async () => reply })
    const outcome = await commitRemoteAccessNetwork(h.input())
    assert.equal(outcome.outcome, 'not-saved')
    assert.equal(h.calls.length, 1)
  }
  {
    const h = harness({ reply: async () => ({ kind: 'outcome-unconfirmed', reason: 'reply lost' }) })
    const outcome = await commitRemoteAccessNetwork(h.input())
    assert.equal(outcome.outcome, 'indeterminate')
    assert.match(outcome.reason ?? '', /reply lost/u)
  }
  {
    const h = harness({ reply: async () => { throw new Error('connection reset') } })
    const outcome = await commitRemoteAccessNetwork(h.input())
    assert.equal(outcome.outcome, 'indeterminate')
    assert.match(outcome.reason ?? '', /connection reset/u)
  }
})

test('an accepted write whose readback differs or loses its authority is unverified, never Saved', async () => {
  const wrong = harness({ reply: async () => ({ kind: 'accepted' }) })
  const wrongOutcome = await commitRemoteAccessNetwork(wrong.input())
  assert.equal(wrongOutcome.outcome, 'unverified', 'the mirror still reads the old values')

  const replaced = harness()
  replaced.setReply(async () => {
    replaced.setState({
      ...replaced.state,
      generation: {},
      network: {
        ...NEXT,
        trustedHosts: [...NEXT.trustedHosts],
        userOverridden: replaced.state.network!.userOverridden,
      },
    })
    return { kind: 'accepted' }
  })
  const replacedOutcome = await commitRemoteAccessNetwork(replaced.input())
  assert.equal(replacedOutcome.outcome, 'unverified')
  assert.match(replacedOutcome.reason ?? '', /Could not check the original Host/u)
})

test('an older Host without the network writer is not-saved with a real reason', async () => {
  const h = harness()
  const outcome = await commitRemoteAccessNetwork({ ...h.input(), setNetwork: undefined })
  assert.equal(outcome.outcome, 'not-saved')
  assert.match(outcome.reason ?? '', /older Host/u)
  assert.equal(h.calls.length, 0)

  const absent = harness()
  const withPreference = await commitRemoteAccessNetwork({
    ...absent.input(),
    readPreference: () => undefined,
  })
  assert.equal(withPreference.outcome, 'not-saved')
})

test('sameRemoteNetworkUpdate compares all four fields by value', () => {
  assert.equal(sameRemoteNetworkUpdate(NEXT, { ...NEXT, trustedHosts: [...NEXT.trustedHosts] }), true)
  assert.equal(sameRemoteNetworkUpdate(NEXT, { ...NEXT, port: 'auto' }), false)
  assert.equal(sameRemoteNetworkUpdate(NEXT, { ...NEXT, trustedHosts: ['other'] }), false)
  assert.equal(sameRemoteNetworkUpdate(undefined, undefined), true)
})
