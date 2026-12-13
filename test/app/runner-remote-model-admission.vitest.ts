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

test('a held Remote activation refuses the model UI entry, waits the typed model, then opens only the live picker', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-3-model-admission-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const catalogEntered = testGate()
  const catalogRelease = testGate()
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  let officialCreateDispatches = 0
  let directoryReads = 0
  let defaultSaves = 0
  try {
    const fixture = await mountRemoteRunner(life, {
      presetId,
      host,
      productionSerializer: true,
      startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
      launchWorkspace: launchProof(host.anchorDir),
      beforeRunnerMount: (presentation, aggregate) => {
        // Hold the activation's LIVE catalog read: the owner is published at C,
        // hydrate may settle, but readiness (and therefore the first-activation
        // pending fact) is still unsettled. This is the post-C not-ready window.
        const commandSource = presentation.commandSource as {
          readCommands(sessionId: string, signal?: AbortSignal): Promise<unknown>
        }
        const origRead = commandSource.readCommands
        let heldOnce = false
        commandSource.readCommands = async function patchedRead(this: unknown, sessionId: string, signal?: AbortSignal) {
          if (!heldOnce) {
            heldOnce = true
            catalogEntered.open()
            await catalogRelease.promise
          }
          return origRead.call(this, sessionId, signal)
        }
        life.defer(() => { commandSource.readCommands = origRead })

        patchHostSessionCreate(life, host, () => { officialCreateDispatches += 1 })

        const models = aggregate.selected.backend.catalog.models
        const origLoadDirectory = models.loadDirectory
        models.loadDirectory = async function patchedModelDirectory(this: unknown, signal?: AbortSignal) {
          directoryReads += 1
          return origLoadDirectory.call(this, signal)
        }
        life.defer(() => { models.loadDirectory = origLoadDirectory })

        const origSaveDefault = models.saveDefaultSelection
        models.saveDefaultSelection = async function patchedSaveDefault(this: unknown, selection: never) {
          defaultSaves += 1
          return origSaveDefault.call(this, selection)
        }
        life.defer(() => { models.saveDefaultSelection = origSaveDefault })
      },
    })
    await waitForGate(catalogEntered, 'the live catalog read is held (post-C not-ready)')
    let actualId: string | undefined
    await waitFor('the activation publishes one Session while readiness is held', () => {
      const created = host.ctx.sessions.list().map(session => String(session.id)).find(id => !before.has(id))
      if (created === undefined) return false
      actualId = created
      return true
    }, 20_000)
    const app = fixture.runnerApp() as unknown as {
      setFullscreen(on: boolean): void
      setDraft(text: string): void
      submitDraft(): void
    }
    app.setFullscreen(true)
    await fixture.vt.waitForRender()
    await fixture.vt.waitForRender()
    const plain = (): string => fixture.vt.getViewport().join('\n').replace(/\x1b\[[0-9;]*m/g, '')
    const footerModelCell = (): { readonly column: number; readonly row: number } | undefined => modelFooterCellOf(fixture.vt)
    await waitFor('the fullscreen footer paints the real model placement', () => footerModelCell() !== undefined, 20_000)
    const readsBefore = directoryReads
    const cell = footerModelCell()!
    // The REAL pointer route: press + release on the painted footer model cell.
    fixture.vt.sendInput(`\x1b[<0;${cell.column + 1};${cell.row + 1}M`)
    fixture.vt.sendInput(`\x1b[<0;${cell.column + 1};${cell.row + 1}m`)
    await waitFor('the gesture-specific preparing refusal', () =>
      plain().includes('open model selection again when ready'), 20_000)
    await fixture.vt.waitForRender()
    assert.equal(plain().includes('Loading models'), false, 'the refused gesture opens no picker/loading panel')
    assert.equal(directoryReads, readsBefore, 'the refused gesture starts no picker directory read')
    assert.equal(defaultSaves, 0, 'the refused gesture dispatches no global-default save')
    assert.equal(host.ctx.sessions.list().filter(session => !before.has(String(session.id))).length, 1,
      'the refused gesture creates no second Session')

    // The typed /model binds to the EXACT in-flight activation: it waits, it
    // does not open a sessionless Save-default panel behind the activation.
    app.setDraft('/model')
    app.submitDraft()
    await fixture.vt.waitForRender()
    assert.equal(defaultSaves, 0, 'the waiting typed /model dispatches no default save')
    assert.equal(plain().includes('Loading models'), false, 'the waiting typed /model opens no panel')

    catalogRelease.open()
    await waitFor('the typed /model opens the live picker after the exact settlement', () =>
      plain().includes('Smoke Model') && plain().includes('Alt Model'), 20_000)
    assert.equal(officialCreateDispatches, 1, 'exactly one official create across launch and typed /model')
    assert.equal(defaultSaves, 0, 'the live picker never uses the private sessionless default RPC')
    assert.ok(actualId !== undefined)

    // A real model selection through the live picker: move to the non-default
    // row and commit. It is one OFFICIAL Session model write, never a default.
    fixture.vt.sendInput('\x1b[B') // ↓ to Alt Model
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    if (fixture.vt.getViewport().join('\n').includes('←→ effort')) fixture.vt.sendInput('\r')
    await waitFor('the exact Session modelSelection is durable', () =>
      hostEventTexts(host, actualId!, 'model/selection').some(value => value.includes('smoke-alt')), 20_000)
    assert.equal(defaultSaves, 0, 'a live model selection never writes the global default')
    assert.equal(hostEventTexts(host, actualId!, 'model/selection').length, 1, 'exactly one durable Session model selection')
  } finally {
    catalogRelease.open()
  }
})
test('a held accepted sessionless /new refuses the reachable model UI entry before the gate starts', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-3-new-preselection-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  const workspaceGate = testGate()
  const workspaceRelease = testGate()
  let creates = 0
  let directoryReads = 0
  let defaultSaves = 0
  try {
    const fixture = await mountRemoteRunner(life, {
      presetId,
      host,
      productionSerializer: true,
      // No normal launch activation: this is a genuinely sessionless surface
      // whose /new is accepted and held in its PRE-GATE Workspace resolution.
      launchWorkspace: launchProof(host.anchorDir),
      beforeRunnerMount: (_presentation, aggregate) => {
        const lifecycle = aggregate.selected.backend.sessionLifecycle as unknown as {
          resolveWorkspace(intent: unknown, signal?: AbortSignal, capture?: unknown): Promise<unknown>
        }
        const origResolve = lifecycle.resolveWorkspace
        lifecycle.resolveWorkspace = async function patchedResolve(this: unknown, ...args: [unknown, AbortSignal?, unknown?]) {
          // Only an accepted /new carries a New-conversation capture; the
          // mount's own Workspace preflight has none, so this park cannot be
          // attributed to the wrong producer.
          if (args[2] !== undefined) {
            workspaceGate.open()
            await workspaceRelease.promise
          }
          return origResolve.apply(this, args)
        }
        life.defer(() => { lifecycle.resolveWorkspace = origResolve })

        patchHostSessionCreate(life, host, () => { creates += 1 })

        const models = aggregate.selected.backend.catalog.models
        const origLoad = models.loadDirectory
        models.loadDirectory = async function patchedLoad(this: unknown, signal?: AbortSignal) {
          directoryReads += 1
          return origLoad.call(this, signal)
        }
        life.defer(() => { models.loadDirectory = origLoad })

        const origSave = models.saveDefaultSelection
        models.saveDefaultSelection = async function patchedSave(this: unknown, selection: never) {
          defaultSaves += 1
          return origSave.call(this, selection)
        }
        life.defer(() => { models.saveDefaultSelection = origSave })
      },
    })
    const plain = (): string => fixture.vt.getViewport().join('\n').replace(/\x1b\[[0-9;]*m/g, '')
    const app = fixture.runnerApp() as unknown as {
      setFullscreen(on: boolean): void
      setDraft(text: string): void
      submitDraft(): void
    }
    await waitFor('the sessionless composer is mounted', () => plain().includes('❯'), 20_000)
    app.setFullscreen(true)
    await waitFor('the fullscreen footer paints the real model placement', () =>
      modelFooterCellOf(fixture.vt) !== undefined, 20_000)
    app.setDraft('/new')
    app.submitDraft()
    await waitForGate(workspaceGate, 'the accepted /new is held in its pre-gate Workspace resolution')
    assert.equal(creates, 0, 'the accepted /new has not dispatched a create')
    assert.equal(host.ctx.sessions.list().filter(session => !before.has(String(session.id))).length, 0)

    // The REAL fullscreen Footer pointer route while the navigation intent is
    // accepted but the gate has not started. This is the EXT-1012-01 window.
    const readsBefore = directoryReads
    const cell = modelFooterCellOf(fixture.vt)
    assert.ok(cell, `the model footer cell must be painted while /new is held:\n${plain()}`)
    fixture.vt.sendInput(`\x1b[<0;${cell!.column + 1};${cell!.row + 1}M`)
    fixture.vt.sendInput(`\x1b[<0;${cell!.column + 1};${cell!.row + 1}m`)
    await waitFor('one visible preparing notice', () => plain().includes('Preparing session'), 20_000)
    await fixture.vt.waitForRender()
    assert.equal(plain().includes('Loading models'), false, 'the refused gesture opens no picker')
    assert.equal(directoryReads, readsBefore, 'the refused gesture starts no model-directory read')
    assert.equal(defaultSaves, 0, 'the refused gesture dispatches no global-default save')
    assert.equal(creates, 0, 'the refused gesture dispatches no Session create')

    // Release the accepted navigation: normal /new must still work.
    workspaceRelease.open()
    let actualId: string | undefined
    await waitFor('the accepted /new commits one Session after release', () => {
      const created = host.ctx.sessions.list().map(session => String(session.id)).find(id => !before.has(id))
      if (created === undefined) return false
      actualId = created
      return true
    }, 25_000)
    assert.equal(creates, 1, 'exactly one official create across the held navigation')
    await waitFor('the published owner is bound and visible', () =>
      fixture.aggregate.wire.client.sessions.binding(SessionId(actualId!)) !== undefined
      && plain().includes('❯'), 20_000)

    // Ready control: the same reachable footer entry now opens the LIVE picker.
    // Wait past the fork's same-cell double-click window from the refused press.
    await new Promise(resolve => setTimeout(resolve, 700))
    await waitFor('the footer model cell returns after the commit', () =>
      modelFooterCellOf(fixture.vt) !== undefined, 20_000)
    const readyCell = modelFooterCellOf(fixture.vt)!
    fixture.vt.sendInput(`\x1b[<0;${readyCell.column + 1};${readyCell.row + 1}M`)
    fixture.vt.sendInput(`\x1b[<0;${readyCell.column + 1};${readyCell.row + 1}m`)
    await waitFor('the live model picker opens after the navigation settled', () =>
      plain().includes('Smoke Model') && plain().includes('Alt Model'), 20_000)
  } finally {
    workspaceRelease.open()
  }
})

test('a typed /model waiting on an unknown activation settlement refuses instead of saving a sessionless default', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-3-model-unknown-settlement-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const createEntered = testGate()
  const createRelease = testGate()
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  let officialCreateDispatches = 0
  let defaultSaves = 0
  let directoryReads = 0
  try {
    const fixture = await mountRemoteRunner(life, {
      presetId,
      host,
      productionSerializer: true,
      startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
      launchWorkspace: launchProof(host.anchorDir),
      beforeRunnerMount: (_presentation, aggregate) => {
        patchHostSessionCreate(life, host, async () => {
          officialCreateDispatches += 1
          createEntered.open()
          await createRelease.promise
          // A DISPATCHED official create can never be classified as a
          // proven pre-create refusal: the settlement is `unknown`.
          throw new Error('controlled post-dispatch create failure')
        })

        const models = aggregate.selected.backend.catalog.models
        const origLoad = models.loadDirectory
        models.loadDirectory = async function patchedLoad(this: unknown, signal?: AbortSignal) {
          directoryReads += 1
          return origLoad.call(this, signal)
        }
        life.defer(() => { models.loadDirectory = origLoad })

        const origSaveDefault = models.saveDefaultSelection
        models.saveDefaultSelection = async function patchedSaveDefault(this: unknown, selection: never) {
          defaultSaves += 1
          return origSaveDefault.call(this, selection)
        }
        life.defer(() => { models.saveDefaultSelection = origSaveDefault })
      },
    })
    await waitForGate(createEntered, 'activation create is held')
    await waitFor('composer is painted while the activation is held', () =>
      fixture.vt.getViewport().join('\n').includes('❯'), 20_000)
    const editor = mountedEditor(fixture)
    // A sessionless mount may already have its OWN standing model read; the
    // observation below is about a NEW picker-directory read caused by the
    // waiting gesture, not that unrelated mount subscription.
    const readsBefore = directoryReads
    editor.setDraft('/model')
    editor.submitDraft()
    await fixture.vt.waitForRender()
    assert.equal(defaultSaves, 0, 'the waiting typed /model dispatches no default save')

    createRelease.open()
    await waitFor('the unknown activation settlement is reported', () => {
      const text = fixture.vt.getViewport().join('\n').replace(/\x1b\[[0-9;]*m/g, '')
      return text.includes('outcome is unconfirmed')
    }, 20_000)
    await fixture.vt.waitForRender()
    const text = fixture.vt.getViewport().join('\n').replace(/\x1b\[[0-9;]*m/g, '')
    assert.equal(defaultSaves, 0, 'an unknown create outcome NEVER degrades into a global-default Save')
    assert.equal(directoryReads, readsBefore, 'the typed command settled without a picker-directory read')
    assert.equal(text.includes('Loading models'), false, 'no sessionless model picker was opened')
    assert.equal(text.includes('Save default'), false, 'the unknown settlement offers no Save-default path')
    assert.equal(text.includes('Smoke Model'), false, 'no hydrated picker rows are present after the decision')
    assert.equal(host.ctx.sessions.list().filter(session => !before.has(String(session.id))).length, 0,
      'the controlled failure created no Session')
    assert.equal(officialCreateDispatches, 1, 'exactly one dispatched create attempt, never retried')
  } finally {
    createRelease.open()
  }
})

test('a typed /model captured during a held activation is the SAME gesture that opens the sessionless picker after refusal', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const presetId = 'rbs-3-refused-held-preset'
  const host = await mountRemotePresentationHost(life, presetId)
  const before = new Set(host.ctx.sessions.list().map(session => String(session.id)))
  const workspaceGate = testGate()
  const workspaceRelease = testGate()
  let creates = 0
  let defaultSaves = 0
  try {
    const fixture = await mountRemoteRunner(life, {
      presetId,
      host,
      productionSerializer: true,
      startupSettlement: { surfaceReady: () => {}, surfaceFailed: () => {}, normalPublicLaunch: true },
      launchWorkspace: launchProof(host.anchorDir),
      beforeRunnerMount: (_presentation, aggregate) => {
        const lifecycle = aggregate.selected.backend.sessionLifecycle as unknown as {
          resolveWorkspace(intent: unknown, signal?: AbortSignal): Promise<unknown>
        }
        const origResolve = lifecycle.resolveWorkspace
        lifecycle.resolveWorkspace = async function patchedResolve(this: unknown, ...args: [unknown, AbortSignal?]) {
          workspaceGate.open()
          await workspaceRelease.promise
          // A PROVEN pre-dispatch refusal: no Host create is dispatched, so the
          // activation settlement is `refused`, never `unknown`.
          throw new Error('controlled pre-dispatch workspace refusal')
        }
        life.defer(() => { lifecycle.resolveWorkspace = origResolve })

        patchHostSessionCreate(life, host, () => { creates += 1 })

        const models = aggregate.selected.backend.catalog.models
        const origSave = models.saveDefaultSelection
        models.saveDefaultSelection = async function patchedSave(this: unknown, selection: never) {
          defaultSaves += 1
          return origSave.call(this, selection)
        }
        life.defer(() => { models.saveDefaultSelection = origSave })
      },
    })
    const plain = (): string => fixture.vt.getViewport().join('\n').replace(/\x1b\[[0-9;]*m/g, '')
    const app = fixture.runnerApp() as unknown as {
      setDraft(text: string): void
      submitDraft(): void
      getDraft(): string
    }
    await waitFor('the composer is mounted while the activation is held', () =>
      plain().includes('❯'), 20_000)
    await waitForGate(workspaceGate, 'the activation is held at Workspace resolution')
    assert.equal(creates, 0)

    // The typed gesture is captured by the controller WHILE the activation is
    // pending. It must not run locally yet.
    app.setDraft('/model')
    app.submitDraft()
    await fixture.vt.waitForRender()
    assert.equal(defaultSaves, 0, 'the waiting gesture has not reached the default writer')
    assert.equal(plain().includes('Loading models'), false, 'the waiting gesture opens no sessionless picker')

    // Settle the activation as refused. The SAME held gesture must now run the
    // registered sessionless /model fallback and open the explicit Save-default
    // panel; zero creates remain.
    workspaceRelease.open()
    await waitFor('the SAME gesture opens the sessionless Save-default picker after refusal', () =>
      plain().includes('Smoke Model') && plain().includes('Alt Model'), 20_000)
    assert.equal(creates, 0, 'the refused activation dispatched no create')
    assert.equal(host.ctx.sessions.list().filter(session => !before.has(String(session.id))).length, 0)
    assert.equal(defaultSaves, 0, 'opening the fallback panel dispatches no default write')
    fixture.vt.sendInput('\r')
    await waitFor('the explicit Save default reaches the global-default adapter once', () => defaultSaves === 1, 20_000)
    assert.equal(creates, 0, 'the fallback default write creates no Session')
    assert.equal(app.getDraft(), '', 'the held command line was consumed exactly once')
  } finally {
    workspaceRelease.open()
  }
})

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
