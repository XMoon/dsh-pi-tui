import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import { DirectConfigPort } from '../../src/runtime/direct/config-direct.ts'

function configOver(ctx: Context): DirectConfigPort {
  return new DirectConfigPort(ctx as never, undefined, () => undefined)
}

test('credential updates refresh the surface until the subscription is disposed', async ({ onTestFinished }) => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const refreshes: string[] = []
  const dispose = configOver(ctx).credentials.onChanged(() => { refreshes.push('refresh') })
  ctx.emit('llm/adapters-updated')
  await Promise.resolve()
  assert.deepEqual(refreshes, [])
  ctx.emit("credentials/reference-updated", credentialRef("DEEPSEEK_API_KEY"))
  await Promise.resolve()
  ctx.emit('credentials/record-updated', credentialKey('llm-pi-ai', 'openai'))
  await Promise.resolve()
  assert.deepEqual(refreshes, ['refresh', 'refresh'])
  dispose()
  ctx.emit('credentials/reference-updated', credentialRef('DEEPSEEK_API_KEY'))
  ctx.emit('credentials/record-updated', credentialKey('llm-pi-ai', 'openai'))
  await Promise.resolve()
  assert.deepEqual(refreshes, ['refresh', 'refresh'])
})
