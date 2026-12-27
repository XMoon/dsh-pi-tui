/**
 * The private `piTuiSkills` Host invalidation stream.
 *
 * Evidence level: the REAL Cordis Context + Typert registry with the
 * production Host service.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/skills.test
 */

import assert from 'node:assert/strict'
import { onTestFinished, test } from 'vitest'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { PiTuiSkillsHostService } from '../../../src/app/host/features/skills.ts'
import type { PiTuiSkillsInvalidationFrame } from '../../../src/runtime/remote/pi-tui-skills-contract.ts'

interface Fixture {
  readonly ctx: Context
  readonly service: PiTuiSkillsHostService
  readonly fiber: Fiber
  dispose(): Promise<void>
}

/** Build the real Host Context the production service is mounted into. */
async function hostFixture(): Promise<Fixture> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  let service!: PiTuiSkillsHostService
  const fiber = ctx.inject(['typert'], pluginCtx => {
    service = new PiTuiSkillsHostService(pluginCtx)
  })
  await fiber
  return {
    ctx,
    service,
    fiber,
    dispose: async () => {
      await fiber.dispose()
      await ctx.fiber.dispose()
    },
  }
}

async function flushSkillEvents(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve))
}

test('the invalidation stream opens with the startup frame and coalesces a Host burst into one pending wake', async () => {
  const fixture = await hostFixture()
  const controller = new AbortController()
  const iterator = fixture.service.watchInvalidations(controller.signal)
  try {
    const opening = await iterator.next()
    assert.deepEqual(opening.value, { kind: 'invalidated' })

    for (let index = 0; index < 5; index += 1) fixture.ctx.emit('skills/change')
    const burst = await iterator.next()
    assert.deepEqual(burst.value, { kind: 'invalidated' })

    // No frame is pending after the single coalesced delivery: the generator's
    // pending bit is process-local and has no timer of its own, so one drained
    // macrotask turn is the complete settlement path for "nothing more queued".
    let additional: PiTuiSkillsInvalidationFrame | undefined
    const pendingNext = iterator.next()
    void pendingNext.then(next => { if (next.done !== true) additional = next.value })
    await flushSkillEvents()
    assert.equal(additional, undefined, 'five synchronous Host events wake ONE pending invalidation')

    fixture.ctx.emit('skills/change')
    const next = await pendingNext
    assert.deepEqual(next.value, { kind: 'invalidated' })
  } finally {
    controller.abort()
    await iterator.return(undefined)
    await fixture.dispose()
  }
})

test('abort and plugin disposal end the stream and release the Host listener', async () => {
  const first = await hostFixture()
  const controller = new AbortController()
  const iterator = first.service.watchInvalidations(controller.signal)
  await iterator.next()
  controller.abort()
  const ended = await iterator.next()
  assert.equal(ended.done, true)
  await first.dispose()

  const second = await hostFixture()
  const disposerController = new AbortController()
  const secondIterator = second.service.watchInvalidations(disposerController.signal)
  await secondIterator.next()
  await second.dispose()
  const closed = await secondIterator.next()
  assert.equal(closed.done, true)
  // The Host listener is gone with the fiber: a later event cannot wake anyone.
  second.ctx.emit('skills/change')
  await flushSkillEvents()
})
