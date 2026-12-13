import assert from 'node:assert/strict'
import { test } from 'vitest'
import { observeTransportDisposal, assertTransportTeardownOnce } from '../support/transport-disposal-observer.ts'
import { ownTransportTeardown } from '../support/transport-teardown-ownership.ts'

test('an owner whose disposer FAILS is not counted as a release', async () => {
  // The teardown observation must separate "the owner's disposer was
  // REACHED" from "the owner's disposer COMPLETED". A disposer that rejects
  // released nothing, so the release count must stay at zero while the call
  // count is one — a count taken before the call would report a release that
  // never happened.
  const failingDispose = async (): Promise<void> => {
    throw new Error('the owner release failed (injected)')
  }
  const aggregate = {
    clientUi: { dispose: failingDispose },
    presentation: { task: { dispose: (): void => {} } },
    backendRuntime: { dispose: (): void => {} },
    wire: {
      client: { dispose: async (): Promise<void> => {} },
      host: { dispose: async (): Promise<void> => {} },
    },
    selected: { disposeTransport: async (): Promise<void> => {} },
  }
  const observed: string[] = []
  const observer = observeTransportDisposal(aggregate, observed)
  await assert.rejects(
    async () => { await aggregate.clientUi.dispose() },
    /the owner release failed \(injected\)/,
    'the owner failure travels to its caller (it is not swallowed by the observer)',
  )
  assert.equal(observer.ownerCalls.clientUi, 1, 'the owner disposer was REACHED')
  assert.equal(observer.ownerReleases.clientUi, 0,
    'the owner was NOT released: its disposer failed, so no release is counted')
  // The exactly-once assertion therefore fails: the teardown is not complete.
  assert.throws(
    () => assertTransportTeardownOnce(observer, 'the transport teardown'),
    /owner releases/,
    'a failed release makes the exactly-once assertion fail',
  )
})


test('the transport fallback does NOT swallow a failed teardown', async () => {
  // The fallback is the LAST cleanup of a runner that never released the
  // transport. If the transport teardown fails there, the failure must reach
  // the caller — the test lifecycle (`test/support/temp-lifecycle.ts`)
  // collects the cleanup failures and reports them. A swallowed failure would
  // leave a resource behind with no trace at all.
  const failing = {
    disposeTransport: async (): Promise<void> => {
      throw new Error('the fallback teardown failed (injected)')
    },
  }
  const ownership = ownTransportTeardown(failing)
  assert.equal(ownership.disposeTransportReached(), false,
    'the transport disposer was never reached, so the fallback owns the teardown')
  await assert.rejects(
    async () => { await ownership.runFallback() },
    /the fallback teardown failed \(injected\)/,
    'a failed fallback teardown is REPORTED, never swallowed',
  )

  // The runner's own teardown REACHED the disposer: the fallback then adds
  // no second call (the production disposer is idempotent), and a failure of
  // that first teardown is still reported to its own caller.
  const released = {
    disposeTransport: async (): Promise<void> => {
      throw new Error('the runner teardown failed (injected)')
    },
  }
  const second = ownTransportTeardown(released)
  await assert.rejects(
    async () => { await released.disposeTransport() },
    /the runner teardown failed \(injected\)/,
    'the runner teardown failure is reported to its own caller',
  )
  assert.equal(second.disposeTransportReached(), true,
    'the transport disposer was reached (the production one is idempotent, so the fallback adds no second call)')
  await second.runFallback()
})
