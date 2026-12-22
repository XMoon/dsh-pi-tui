import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createFullscreenOnlyCompanionRouter,
  fullscreenOnlyCompanionRouter,
  type CompanionTargetSpec,
} from '../../src/app/companion/open-router.ts'

function targetSpec(openFullscreen: () => Promise<void>): CompanionTargetSpec {
  return {
    targetKey: 'job:session-1:job-1',
    panelId: 'job',
    slotClass: 'readonly-inspector',
    title: 'Job output',
    cwd: '/workspace',
    payload: {
      kind: 'job',
      sessionId: 'session-1',
      jobId: 'job-1',
      opening: { kind: 'bash', label: 'bash', status: 'running' },
      theme: 'dark',
    },
    openFullscreen,
  }
}

test('the fullscreen-only router reports no split capability and opens fullscreen', async () => {
  assert.equal(fullscreenOnlyCompanionRouter.canSplitRight(), false)
  let opened = 0
  const result = await fullscreenOnlyCompanionRouter.open(targetSpec(async () => { opened += 1 }))
  assert.equal(opened, 1)
  assert.deepEqual(result, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
})

test('the fullscreen-only router reports forced when fullscreen is explicitly requested', async () => {
  let opened = 0
  const result = await createFullscreenOnlyCompanionRouter().open(
    targetSpec(async () => { opened += 1 }),
    { forceFullscreen: true },
  )
  assert.equal(opened, 1)
  assert.deepEqual(result, { kind: 'opened-fullscreen', reason: 'forced' })
})

test('the fullscreen-only router propagates an open failure without swallowing it', async () => {
  const failure = new Error('fullscreen open failed')
  const router = createFullscreenOnlyCompanionRouter()
  let opened = 0
  await assert.rejects(
    router.open(targetSpec(async () => {
      opened += 1
      throw failure
    })),
    error => error === failure,
  )
  assert.equal(opened, 1)
})
