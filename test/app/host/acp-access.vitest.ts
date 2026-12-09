/**
 * UNIT: the private `piTuiAcpAccess` Host service facade (PO-1B).
 *
 * The service owns NO socket, scope or enabled flag: it forwards strictly to the
 * CURRENT entry-owned controller read from the root Host Context
 * (`piTuiAcpOwner`). A Host without an installed owner answers a truthful
 * `unavailable` and never starts a listener; a rejected mutation propagates
 * instead of being swallowed; and each call re-reads the live controller rather
 * than caching a composition snapshot.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/acp-access.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { PiTuiAcpAccessHostService } from '../../../src/app/host/features/acp-access.ts'
import type { PiTuiAcpAccessStatus } from '../../../src/runtime/remote/pi-tui-acp-access-contract.ts'

/** Build a real Host Context with a structural typert and (optionally) the owner. */
async function makeService(owner?: unknown): Promise<{
  service: PiTuiAcpAccessHostService
  ctx: Context
  releaseOwner: () => Promise<void>
  dispose: () => Promise<void>
}> {
  const ctx = new Context()
  ctx.provide('typert', { register: async () => undefined })
  const releaseOwner = owner === undefined ? async () => {} : ctx.provide('piTuiAcpOwner', owner)
  const fiber = ctx.inject(PiTuiAcpAccessHostService.inject, pluginCtx => {
    new PiTuiAcpAccessHostService(pluginCtx)
  })
  await fiber
  const service = ctx.reflect.get('piTuiAcpAccess') as PiTuiAcpAccessHostService
  return {
    service,
    ctx,
    releaseOwner: async () => { await releaseOwner() },
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

test('UNIT: with no installed owner the service answers a truthful unavailable', async () => {
  const { service, dispose } = await makeService(undefined)
  try {
    const status = await service.getStatus()
    assert.equal(status.state, 'unavailable')
    assert.match((status as { reason: string }).reason, /not available/u)
    const toggled = await service.setEnabled(true)
    assert.equal(toggled.state, 'unavailable')
  } finally {
    await dispose()
  }
})

test('UNIT: the service forwards getStatus/setEnabled to the live controller', async () => {
  const calls: boolean[] = []
  let state: PiTuiAcpAccessStatus = { state: 'disabled' }
  const owner = {
    getStatus: async () => state,
    setEnabled: async (enabled: boolean) => {
      calls.push(enabled)
      state = enabled ? { state: 'enabled' } : { state: 'disabled' }
      return state
    },
  }
  const { service, ctx, releaseOwner, dispose } = await makeService(owner)
  try {
    assert.deepEqual(await service.getStatus(), { state: 'disabled' })
    assert.deepEqual(await service.setEnabled(true), { state: 'enabled' })
    assert.deepEqual(await service.setEnabled(false), { state: 'disabled' })
    assert.deepEqual(calls, [true, false])
    const nextCalls: boolean[] = []
    await releaseOwner()
    assert.equal((await service.getStatus()).state, 'unavailable')
    ctx.provide('piTuiAcpOwner', {
      getStatus: async () => ({ state: 'changing' }),
      setEnabled: async (enabled: boolean) => { nextCalls.push(enabled); return { state: 'disabled' } },
    })
    assert.deepEqual(await service.getStatus(), { state: 'changing' })
    assert.deepEqual(await service.setEnabled(true), { state: 'disabled' })
    assert.deepEqual(nextCalls, [true])
    assert.deepEqual(calls, [true, false])
  } finally {
    await dispose()
  }
})

test('UNIT: a rejected mutation propagates (never swallowed into a fabricated state)', async () => {
  const owner = {
    getStatus: async () => ({ state: 'disabled' } as PiTuiAcpAccessStatus),
    setEnabled: async () => { throw new Error('socket in use') },
  }
  const { service, dispose } = await makeService(owner)
  try {
    await assert.rejects(service.setEnabled(true), /socket in use/u)
    // A later status read is still truthful.
    assert.deepEqual(await service.getStatus(), { state: 'disabled' })
  } finally {
    await dispose()
  }
})
