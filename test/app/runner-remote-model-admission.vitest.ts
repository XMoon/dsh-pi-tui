/** Mounted PiTui model admission against the real in-process Host/Client and existing runner fixture. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { testGate, waitForGate, patchHostSessionCreate, launchProof, hostEventTexts, mountedEditor, mountRemotePresentationHost, mountRemoteRunner } from '../support/runner-remote-presentation-fixture.ts'

/** The exact footer model cell of the remote fixture (the fullscreen pointer route). */
function modelFooterCellOf(vt: { getViewport(): string[] }): { readonly column: number; readonly row: number } | undefined {
  const lines = vt.getViewport()
  for (let row = lines.length - 1; row >= Math.max(0, lines.length - 6); row -= 1) {
    const text = lines[row]!.replace(/\x1b\[[0-9;]*m/g, '')
    const index = text.indexOf('smoke/smoke')
    if (index >= 0) return { column: index + 2, row }
  }
  return undefined
}

test('normal public Remote activation displays the real Host model before the first prompt', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-2-effective-model-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  const fixture = await mountRemoteRunner(life, {
    presetId,
    host,
    productionSerializer: true,
    startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
    launchWorkspace: launchProof(host.anchorDir),
  })
  let actualId: string | undefined
  await waitFor('activation retains an open Session', () => {
    actualId = host.ctx.sessions.list().map(session => String(session.id)).find(id => !before.has(id))
    const binding = actualId === undefined ? undefined : fixture.aggregate.wire.client.sessions.binding(SessionId(actualId))
    return binding?.session.getSnapshot().openState === 'open'
      && fixture.vt.getViewport().join('\n').includes('❯')
  }, 20_000)
  assert.ok(actualId !== undefined)
  assert.equal(host.ctx.sessions.list().filter(session => !before.has(String(session.id))).length, 1)
  const binding = fixture.aggregate.wire.client.sessions.binding(SessionId(actualId))
  assert.ok(binding !== undefined, 'activation retains the exact ordinary Session binding')
  assert.equal(binding.session.getSnapshot().openState, 'open', 'the retained subject is officially open')
  assert.deepEqual(binding.session.projections.faceOf('modelSelection').getSnapshot(),
    { lastUsed: null, next: null }, 'the activated blank has no recorded model selection')
  const agent = host.ctx.agents.get(SessionId(actualId)) as unknown as {
    model: { current(): { provider: string; model: string } }
  }
  assert.deepEqual(agent.model.current(), { provider: 'smoke', model: 'smoke' },
    'the real Host Agent exposes the effective default model before any prompt')
  const app = fixture.runnerApp() as unknown as {
    statusStore: { snapshot(): { composition?: { model?: { provider?: string; id?: string } } } }
    welcomeCard: { render(width: number): readonly string[] }
  }
  try {
    await waitFor('structured status, Welcome facts, and bounded Footer display the real Agent model before any prompt', () => {
      const model = app.statusStore.snapshot().composition?.model
      const footerLines = fixture.vt.getViewport().filter(line => line.trim() !== '').slice(-3).join('\n')
      return model?.provider === 'smoke'
        && model.id === 'smoke'
        && app.welcomeCard.render(120).join('\n').includes('smoke/smoke')
        && footerLines.includes('smoke/smoke')
    }, 20_000)
  } catch (error) {
    const model = app.statusStore.snapshot().composition?.model
    const frame = fixture.vt.getViewport().join('\n')
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nstructured model: ${JSON.stringify(model)}\nlast frame:\n${frame}`)
  }
  assert.equal(host.ctx.sessions.list().filter(s => !before.has(String(s.id))).length, 1)
  assert.strictEqual(fixture.aggregate.wire.client.sessions.binding(SessionId(actualId)), binding,
    'the retained Session binding remains the exact same instance after Footer paint')
  assert.deepEqual(binding.session.projections.faceOf('modelSelection').getSnapshot(),
    { lastUsed: null, next: null }, 'model display must leave raw modelSelection empty')
  for (const event of ['user/message', 'turn/start', 'request/header', 'model/selection'] as const) {
    assert.equal(hostEventTexts(host, actualId, event).length, 0,
      `${event} must not be invented by configuration observation`)
  }
})
