/**
 * Advanced companion panel registry, facade, validator and normalized input
 * contracts (Slice 2 §4.1).
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { PI_TUI_EXTENSIONS_SERVICE, apply as applyExtensionHost } from '../../src/extensions.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { ADVANCED_API_LEVEL, advanced } from '../../src/extension/advanced.ts'
import { createPluginPanelHost } from '../../src/app/companion/plugin-panel-host.ts'
import type {
  RemoteCompanionPanelCapability,
  RemoteCompanionPanelStream,
} from '../../src/app/application-runtime.ts'
import { API_VERSION } from '../../src/extension/public-types.ts'
import type {
  AdvancedCompanionPanelContribution,
  AdvancedCompanionPanelHandle,
  AdvancedCompanionPanelOpenResult,
  AdvancedOpenCompanionPanelOptions,
} from '../../src/extension/advanced-types.ts'
import {
  CompanionPanelRegistry,
  type CompanionPanelHostSeam,
  type CompanionPanelOpenRequest,
} from '../../src/extension/internal/companion-panel-registry.ts'
import type { ExtensionLedger } from '../../src/extension/internal/ledger.ts'
import { validateExtensionView } from '../../src/extension/internal/view-validator.ts'
import { normalizeInputEvent } from '../../src/extension/internal/input-events.ts'
import { isCanonicalCompanionPanelId } from '../../src/app/companion/settings.ts'
import type { ContributionHealth, PiTuiApiInfo } from '../../src/extension/public-types.ts'

interface ConcreteService {
  api(): PiTuiApiInfo
  readonly companionPanels: CompanionPanelRegistry
  _ledger(): ExtensionLedger
  _recordRegistryHealthRef(slot: string, id: string): { slot: string; id: string; owner: string } | undefined
  setCompanionPanelHost(surfaceId: string, seam: CompanionPanelHostSeam): void
  attachSurface(
    bridge: { subscribe(listener: (state: never) => void): () => void },
    capabilities: ReadonlySet<string>,
    surfaceId: string,
    requestRender?: (force?: boolean) => void,
  ): void
  detachSurface(surfaceId?: string): void
  _advancedRegisterCompanionPanel(spec: AdvancedCompanionPanelContribution): AdvancedCompanionPanelHandle
  _advancedOpenCompanionPanel(
    id: string,
    options?: AdvancedOpenCompanionPanelOptions,
  ): Promise<AdvancedCompanionPanelOpenResult>
}

async function mountHost(): Promise<{ ctx: Context; service: ConcreteService }> {
  const ctx = new Context()
  await ctx.plugin(Loader)
  await mount(ctx, (c) => { c.provide(TUI_STARTUP_SERVICE, {}) })
  await mount(ctx, applyExtensionHost)
  return { ctx, service: ctx.get(PI_TUI_EXTENSIONS_SERVICE) as unknown as ConcreteService }
}

async function mount(
  ctx: Context,
  plugin: (ctx: Context) => void,
): Promise<() => Promise<void>> {
  const fiber = ctx.plugin(plugin)
  await fiber
  return () => fiber.dispose()
}

async function mountOwner(
  ctx: Context,
  name: string | undefined,
  register: (ui: ReturnType<typeof advanced>, service: ConcreteService) => void,
): Promise<{ unload: () => Promise<void>; service: ConcreteService; ui: ReturnType<typeof advanced> }> {
  let captured: ConcreteService | undefined
  let facade: ReturnType<typeof advanced> | undefined
  const apply = (c: Context): void => {
    captured = c.get(PI_TUI_EXTENSIONS_SERVICE) as unknown as ConcreteService
    facade = advanced(captured)
    register(facade, captured)
  }
  const fiber = name === undefined ? ctx.plugin(apply) : ctx.plugin({ name, apply })
  await fiber
  assert.ok(captured !== undefined && facade !== undefined)
  return { service: captured, ui: facade, unload: () => fiber.dispose() }
}

function panelSpec(id: string, overrides: Partial<AdvancedCompanionPanelContribution> = {}): AdvancedCompanionPanelContribution {
  return {
    id,
    label: `Panel ${id}`,
    description: 'Test companion panel',
    slotClass: 'readonly-inspector',
    order: 10,
    create: () => ({
      initialView: { kind: 'text', spans: [{ text: `panel ${id}` }] },
      dispose: () => {},
    }),
    ...overrides,
  }
}

function healthFor(service: ConcreteService, panelId: string): readonly ContributionHealth[] {
  return service._ledger().healthSnapshot().filter(
    record => record.extensionPoint === 'advanced.companion.panel' && record.id === panelId,
  )
}

test('advanced() rejects a host missing either companion seam method', () => {
  const complete = {
    api: () => ({ apiVersion: 2, hostVersion: 'test', capabilities: new Set<string>(), deprecations: new Map() }),
    _advancedCaptureInput: () => undefined,
    _advancedShowInteractiveOverlay: () => undefined,
    _advancedEditorControls: () => undefined,
    _advancedUiSelect: () => Promise.resolve(undefined),
    _advancedUiConfirm: () => Promise.resolve(false),
    _advancedUiInput: () => Promise.resolve(undefined),
    _advancedUiNotify: () => {},
    _advancedUiCustom: () => Promise.resolve(undefined),
    _advancedHostState: () => undefined,
    _advancedRegisterCompanionPanel: () => undefined,
    _advancedOpenCompanionPanel: () => Promise.resolve(undefined),
  }
  assert.doesNotThrow(() => advanced(complete as never))
  const missingRegister = { ...complete } as Record<string, unknown>
  delete missingRegister._advancedRegisterCompanionPanel
  assert.throws(() => advanced(missingRegister as never), /does not implement the advanced seam/)
  const missingOpen = { ...complete } as Record<string, unknown>
  delete missingOpen._advancedOpenCompanionPanel
  assert.throws(() => advanced(missingOpen as never), /does not implement the advanced seam/)
})

test('service advertises the capability, keeps API levels, and exposes the facade', async () => {
  const { ctx, service } = await mountHost()
  try {
    assert.equal(API_VERSION, 2)
    assert.equal(ADVANCED_API_LEVEL, 1)
    assert.equal(service.api().apiVersion, 2)
    assert.equal(service.api().capabilities.has('advanced.companion.panel'), true)
    let handle: AdvancedCompanionPanelHandle | undefined
    const owner = await mountOwner(ctx, 'facade', (ui) => {
      handle = ui.companion.registerPanel(panelSpec('alpha'))
      assert.equal(typeof ui.companion.openPanel, 'function')
    })
    assert.ok(handle !== undefined)
    assert.equal(handle.panelId, 'ext:facade/alpha')
    handle.dispose()
    const result = await owner.ui.companion.openPanel('alpha')
    assert.deepEqual(result, { kind: 'failed', reason: 'not-registered' })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('public registration handle.dispose during companion create still disposes the returned instance once', async () => {
  const { ctx, service } = await mountHost()
  try {
    const channelId = '0123456789abcdef0123456789abcdef'
    const closed: Array<{ readonly channelId: string; readonly reason: string }> = []
    let releaseAttached!: () => void
    const watchEvents = (): RemoteCompanionPanelStream => {
      let yielded = false
      let disposed = false
      let wake: (() => void) | undefined
      return {
        dispose: () => {
          disposed = true
          wake?.()
        },
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<unknown>> => {
            if (!yielded) {
              await new Promise<void>(resolve => { releaseAttached = resolve })
              yielded = true
              return { done: false, value: { kind: 'attached', width: 80, height: 22 } }
            }
            if (disposed) return { done: true, value: undefined }
            await new Promise<void>(resolve => { wake = resolve })
            return { done: true, value: undefined }
          },
        }),
      }
    }
    const capability: RemoteCompanionPanelCapability = {
      openChannel: async () => ({ ok: true, value: { ok: true, channelId } }),
      publishFrame: async () => ({ ok: true, value: { ok: true, accepted: true } }),
      closeChannel: async (closedChannelId, reason) => {
        closed.push({ channelId: closedChannelId, reason })
        return { ok: true, value: { ok: true } }
      },
      attachCompanion: () => { throw new Error('main-side seam does not attach') },
      sendInput: async () => ({ ok: true, value: { ok: true } }),
      watchEvents,
    }
    const host = createPluginPanelHost({
      router: {
        canSplitRight: () => true,
        open: async (spec) => {
          const prepared = spec.prepareSplit === undefined
            ? undefined
            : await spec.prepareSplit(new AbortController().signal)
          if (prepared === undefined) {
            await spec.openFullscreen()
            return { kind: 'opened-fullscreen', reason: 'split-failed' }
          }
          return { kind: 'opened-pane', host: 'fake', paneId: 'pane-1' }
        },
      },
      openFullscreenOverlay: () => { throw new Error('unexpected fullscreen fallback') },
      getThemeTone: () => 'dark',
      recordError: () => {},
      clearError: () => {},
      companionPanel: {
        capability,
        diag: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} },
      },
    })
    service.setCompanionPanelHost('surface', host)
    let handle: AdvancedCompanionPanelHandle | undefined
    let capturedCtx: import('../../src/extension/advanced-types.ts').AdvancedCompanionPanelContext | undefined
    let instanceDisposed = 0
    const owner = await mountOwner(ctx, 'public-dispose', (ui) => {
      handle = ui.companion.registerPanel(panelSpec('during-create', {
        create: (panelCtx) => {
          capturedCtx = panelCtx
          handle!.dispose()
          return {
            initialView: { kind: 'text', spans: [{ text: 'late instance' }] },
            dispose: () => { instanceDisposed += 1 },
          }
        },
      }))
    })
    assert.ok(handle !== undefined)
    assert.deepEqual(await owner.ui.companion.openPanel('during-create'), {
      kind: 'opened-pane',
      host: 'fake',
      paneId: 'pane-1',
    })
    releaseAttached()
    for (let index = 0; index < 64 && instanceDisposed === 0; index += 1) await Promise.resolve()
    assert.equal(instanceDisposed, 1, 'the returned instance is disposed after public handle.dispose() during create')
    assert.deepEqual(closed, [{ channelId, reason: 'closed-by-plugin' }])
    capturedCtx!.update({ kind: 'text', spans: [{ text: 'after close' }] })
    capturedCtx!.setTitle('After close')
    capturedCtx!.close()
    await Promise.resolve()
    assert.equal(instanceDisposed, 1)
    assert.equal(closed.length, 1)
    host.dispose()
  } finally {
    await ctx.fiber.dispose()
  }
})

test('canonical registration validates ids, labels, owners and duplicates', async () => {
  const registry = new CompanionPanelRegistry()
  const create = () => ({ initialView: { kind: 'text' as const, spans: [{ text: 'ok' }] } })
  const valid = registry.register({
    id: 'my.panel_1-test',
    label: 'My panel',
    description: 'desc',
    slotClass: 'interactive',
    order: 5,
    create,
    owner: '1:acme',
    stableOwner: 'acme',
  })
  assert.equal(valid.descriptor.panelId, 'ext:acme/my.panel_1-test')
  assert.equal(isCanonicalCompanionPanelId(valid.descriptor.panelId), true)
  assert.equal(valid.descriptor.owner, 'acme')
  assert.equal(valid.owner, '1:acme')
  assert.equal(registry.ownerOf(valid.descriptor.panelId), '1:acme')
  assert.equal(registry.get(valid.descriptor.panelId)?.label, 'My panel')
  assert.equal(registry.getRecord(valid.descriptor.panelId)?.registrationGeneration, valid.registrationGeneration)

  for (const badId of ['MyPanel', 'has space', 'a/b', '-leading', 'x'.repeat(65), 'bad\u0007id']) {
    assert.throws(() => registry.register({
      id: badId, label: 'Bad', create, owner: '1:acme', stableOwner: 'acme',
    }))
  }
  for (const badOwner of ['', ' padded', 'trailing ', 'ctrl\u0001owner']) {
    assert.throws(() => registry.register({
      id: 'ok-id', label: 'Bad', create, owner: '1:bad', stableOwner: badOwner,
    }))
  }
  assert.throws(() => registry.register({
    id: 'ok-id', label: '   ', create, owner: '1:acme', stableOwner: 'acme',
  }))
  assert.throws(() => registry.register({
    id: 'ok-id', label: 'x'.repeat(81), create, owner: '1:acme', stableOwner: 'acme',
  }))
  assert.throws(() => registry.register({
    id: 'ok-id', label: 'Ok', description: 'x'.repeat(201), create, owner: '1:acme', stableOwner: 'acme',
  }))
  assert.throws(() => registry.register({
    id: 'ok-id', label: 'Ok', create: 'nope' as never, owner: '1:acme', stableOwner: 'acme',
  }))
  assert.throws(() => registry.register({
    id: 'my.panel_1-test', label: 'Duplicate', create, owner: '1:acme', stableOwner: 'acme',
  }), /already registered/)

  registry.register({
    id: 'z-last', label: 'Z', order: 10, create, owner: '1:acme', stableOwner: 'acme',
  })
  registry.register({
    id: 'a-first', label: 'A', order: 1, create, owner: '1:acme', stableOwner: 'acme',
  })
  assert.deepEqual(registry.list().map(panel => panel.panelId), [
    'ext:acme/a-first', 'ext:acme/my.panel_1-test', 'ext:acme/z-last',
  ])
  assert.equal(registry.unregister('ext:acme/a-first', 999), false, 'generation mismatch cannot remove')
  assert.equal(registry.unregister('ext:acme/a-first', registry.getRecord('ext:acme/a-first')!.registrationGeneration), true)
  assert.equal(registry.unregister('ext:acme/a-first', 1), false, 'second dispose is idempotent')
})

test('owner attribution, health tracking and registry identity use the uid-qualified owner', async () => {
  const { ctx, service } = await mountHost()
  try {
    let handle: AdvancedCompanionPanelHandle | undefined
    const owner = await mountOwner(ctx, 'health-owner', (ui) => {
      handle = ui.companion.registerPanel(panelSpec('health'))
    })
    const record = service.companionPanels.getRecord('ext:health-owner/health')
    assert.ok(record !== undefined)
    assert.match(record.owner, /:health-owner$/)
    assert.equal(service.companionPanels.ownerOf(record.descriptor.panelId), record.owner)
    const health = healthFor(service, record.descriptor.panelId)
    assert.equal(health.length, 1)
    assert.equal(health[0]?.owner, record.owner)
    assert.equal(health[0]?.state, 'active')
    const ref = service._recordRegistryHealthRef('advanced.companion.panel', record.descriptor.panelId)
    assert.deepEqual(ref, {
      slot: 'advanced.companion.panel',
      id: record.descriptor.panelId,
      owner: record.owner,
    })
    handle?.dispose()
    assert.equal(service.companionPanels.getRecord(record.descriptor.panelId), undefined)
    assert.equal(healthFor(service, record.descriptor.panelId).length, 0)
    await owner.unload()
  } finally {
    await ctx.fiber.dispose()
  }
})

test('caller namespace isolation and surface-unavailable results', async () => {
  const { ctx, service } = await mountHost()
  try {
    const opened: CompanionPanelOpenRequest[] = []
    service.setCompanionPanelHost('surface-a', {
      openPanel: async (request) => {
        opened.push(request)
        return { kind: 'opened-fullscreen', reason: 'forced' }
      },
      closePanel: () => {},
    })
    const alpha = await mountOwner(ctx, 'alpha', (ui) => {
      ui.companion.registerPanel(panelSpec('shared'))
    })
    const beta = await mountOwner(ctx, 'beta', () => {})
    const result = await beta.ui.companion.openPanel('shared')
    assert.deepEqual(result, { kind: 'failed', reason: 'not-registered' })
    assert.equal(opened.length, 0)

    const emptyId = await alpha.ui.companion.openPanel('   ')
    assert.deepEqual(emptyId, { kind: 'failed', reason: 'not-registered' })

    const openedByAlpha = await alpha.ui.companion.openPanel('shared', { forceFullscreen: true })
    assert.deepEqual(openedByAlpha, { kind: 'opened-fullscreen', reason: 'forced' })
    assert.equal(opened.length, 1)
    assert.equal(opened[0]?.healthRef.id, 'ext:alpha/shared')
    assert.equal(opened[0]?.options?.forceFullscreen, true)

    // Blank stable owner namespace resolves as not-registered.
    const blank = await mountOwner(ctx, ' ', () => {})
    const blankResult = await blank.ui.companion.openPanel('shared')
    assert.deepEqual(blankResult, { kind: 'failed', reason: 'not-registered' })
    await blank.unload()

    await beta.unload()
    await alpha.unload()
    const gone = await mountOwner(ctx, 'alpha', () => {})
    const goneResult = await gone.ui.companion.openPanel('shared')
    assert.deepEqual(goneResult, { kind: 'failed', reason: 'not-registered' })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('openPanel before surface attach and stale detachSurface lease isolation', async () => {
  const { ctx, service } = await mountHost()
  try {
    let handle: AdvancedCompanionPanelHandle | undefined
    const owner = await mountOwner(ctx, 'lease-owner', (ui) => {
      handle = ui.companion.registerPanel(panelSpec('lease'))
    })
    assert.ok(handle !== undefined)
    const noHost = await owner.service._advancedOpenCompanionPanel('lease')
    assert.deepEqual(noHost, { kind: 'failed', reason: 'surface-unavailable' })

    service.attachSurface({ subscribe: () => () => {} }, new Set(), 'surface-a')
    service.setCompanionPanelHost('surface-a', {
      openPanel: async () => ({ kind: 'opened-fullscreen', reason: 'forced' }),
      closePanel: () => {},
    })
    service.attachSurface({ subscribe: () => () => {} }, new Set(), 'surface-b')
    const calls: string[] = []
    service.setCompanionPanelHost('surface-b', {
      openPanel: async () => {
        calls.push('surface-b')
        return { kind: 'opened-fullscreen', reason: 'forced' }
      },
      closePanel: () => {},
    })
    service.detachSurface('surface-a')
    const result = await owner.service._advancedOpenCompanionPanel('lease')
    assert.equal(result.kind, 'opened-fullscreen')
    assert.deepEqual(calls, ['surface-b'])
    service.detachSurface('surface-b')
    const after = await owner.service._advancedOpenCompanionPanel('lease')
    assert.deepEqual(after, { kind: 'failed', reason: 'surface-unavailable' })
    handle.dispose()
  } finally {
    await ctx.fiber.dispose()
  }
})

test('unload and explicit dispose are idempotent and use the exact cleanup reason', async () => {
  const { ctx, service } = await mountHost()
  try {
    const closed: Array<{ panelId: string; generation: number; reason: string }> = []
    service.setCompanionPanelHost('surface', {
      openPanel: async () => ({ kind: 'opened-fullscreen', reason: 'forced' }),
      closePanel: (panelId, generation, reason) => {
        closed.push({ panelId, generation, reason })
      },
    })
    let explicitHandle: AdvancedCompanionPanelHandle | undefined
    const explicitOwner = await mountOwner(ctx, 'explicit', (ui) => {
      explicitHandle = ui.companion.registerPanel(panelSpec('explicit'))
    })
    assert.ok(explicitHandle !== undefined)
    const record = service.companionPanels.getRecord('ext:explicit/explicit')
    assert.ok(record !== undefined)
    explicitHandle.dispose()
    explicitHandle.dispose()
    assert.deepEqual(closed, [{
      panelId: 'ext:explicit/explicit',
      generation: record.registrationGeneration,
      reason: 'disposed',
    }])
    assert.equal(service.companionPanels.getRecord('ext:explicit/explicit'), undefined)
    assert.equal(healthFor(service, 'ext:explicit/explicit').length, 0)
    await explicitOwner.unload()
    assert.equal(closed.length, 1, 'fiber unload after explicit dispose does not repeat cleanup')

    let fiberHandle: AdvancedCompanionPanelHandle | undefined
    const fiberOwner = await mountOwner(ctx, 'fiber', (ui) => {
      fiberHandle = ui.companion.registerPanel(panelSpec('fiber'))
    })
    assert.ok(fiberHandle !== undefined)
    const fiberRecord = service.companionPanels.getRecord('ext:fiber/fiber')
    assert.ok(fiberRecord !== undefined)
    await fiberOwner.unload()
    assert.deepEqual(closed.at(-1), {
      panelId: 'ext:fiber/fiber',
      generation: fiberRecord.registrationGeneration,
      reason: 'plugin-unloaded',
    })
    assert.equal(service.companionPanels.getRecord('ext:fiber/fiber'), undefined)
    assert.equal(healthFor(service, 'ext:fiber/fiber').length, 0)
    fiberHandle.dispose()
    assert.equal(closed.length, 2, 'late explicit dispose after unload is inert')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('synchronous same-owner re-registration inside a companionPanels subscriber preserves new health', async () => {
  const { ctx, service } = await mountHost()
  try {
    let registry!: CompanionPanelRegistry
    let firstHandle: AdvancedCompanionPanelHandle | undefined
    let secondHandle: AdvancedCompanionPanelHandle | undefined
    let ownerFacade: ReturnType<typeof advanced> | undefined
    const owner = await mountOwner(ctx, 'reentrant-owner', (ui, svc) => {
      ownerFacade = ui
      registry = svc.companionPanels
      firstHandle = ui.companion.registerPanel(panelSpec('reentrant'))
    })
    assert.ok(firstHandle !== undefined && ownerFacade !== undefined)
    const firstRecord = registry.getRecord('ext:reentrant-owner/reentrant')
    assert.ok(firstRecord !== undefined)
    let reentered = false
    const unsubscribe = registry.subscribe(() => {
      if (reentered) return
      reentered = true
      secondHandle = ownerFacade!.companion.registerPanel(panelSpec('reentrant'))
    })
    firstHandle.dispose()
    unsubscribe()
    assert.equal(reentered, true)
    assert.ok(secondHandle !== undefined)
    const secondRecord = registry.getRecord('ext:reentrant-owner/reentrant')
    assert.ok(secondRecord !== undefined)
    assert.ok(secondRecord.registrationGeneration > firstRecord.registrationGeneration)
    assert.equal(secondRecord.descriptor.label, 'Panel reentrant')
    const health = healthFor(service, 'ext:reentrant-owner/reentrant')
    assert.equal(health.length, 1, 'old cleanup must not delete the replacement health record')
    assert.equal(health[0]?.owner, secondRecord.owner)
    assert.equal(health[0]?.state, 'active')
    secondHandle.dispose()
    assert.equal(healthFor(service, 'ext:reentrant-owner/reentrant').length, 0)
    await owner.unload()
  } finally {
    await ctx.fiber.dispose()
  }
})

test('validateExtensionView accepts and clones all six variants', () => {
  const valid = {
    kind: 'stack' as const,
    direction: 'vertical' as const,
    gap: 1,
    basis: 1,
    grow: 2,
    shrink: 0,
    children: [
      { kind: 'text' as const, spans: [{ text: 'hi', tone: 'primary' as const, emphasis: 'strong' as const }], wrap: false },
      { kind: 'markdown' as const, markdown: '# title' },
      { kind: 'spacer' as const, rows: 2 },
      { kind: 'frame' as const, width: 20, child: { kind: 'rows' as const, maxRows: 3, rows: [
        { kind: 'text' as const, spans: [{ text: 'row' }] },
      ] } },
    ],
  }
  const result = validateExtensionView(valid)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.view, valid)
  assert.notEqual(result.view, valid)
  const stacked = result.view as Extract<typeof result.view, { kind: 'stack' }>
  assert.notEqual(stacked.children, valid.children)
  assert.notEqual(stacked.children[0], valid.children[0])
  const text = stacked.children[0] as Extract<typeof valid.children[0], { kind: 'text' }>
  const originalText = valid.children[0] as { spans: Array<{ text: string }> }
  originalText.spans[0]!.text = 'mutated'
  assert.equal(text.spans[0]?.text, 'hi', 'sanitized clone is immune to post-validation mutation')
  assert.equal('extra' in result.view, false)
})

test('validateExtensionView strips unknown hostile properties without reading them', () => {
  const binaryDag = (() => {
    let current: unknown = { kind: 'spacer', rows: 0 }
    for (let index = 0; index < 24; index += 1) {
      current = { kind: 'stack', direction: 'vertical', children: [current, current] }
    }
    return current
  })()
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  let getterTouched = false
  const node: Record<string, unknown> = { kind: 'text', spans: [{ text: 'safe' }] }
  node.extraDag = binaryDag
  node.extraBigInt = 1n
  node.extraCycle = cyclic
  Object.defineProperty(node, 'extraBoom', {
    enumerable: true,
    get() {
      getterTouched = true
      throw new Error('unknown key must not be read')
    },
  })
  const result = validateExtensionView(node)
  assert.equal(result.ok, true)
  assert.equal(getterTouched, false)
  if (!result.ok) return
  assert.equal('extraDag' in result.view, false)
  assert.equal('extraBigInt' in result.view, false)
  assert.equal('extraCycle' in result.view, false)
  assert.doesNotThrow(() => JSON.stringify(result.view))
})

test('validateExtensionView rejects invalid trees and hostile inputs without throwing', () => {
  const resultOf = (value: unknown) => {
    let result: ReturnType<typeof validateExtensionView> | undefined
    assert.doesNotThrow(() => { result = validateExtensionView(value) })
    assert.ok(result !== undefined)
    assert.equal(result.ok, false)
    return result.reason
  }
  const sharedDag = (() => {
    let current: unknown = { kind: 'spacer', rows: 0 }
    for (let index = 0; index < 24; index += 1) {
      current = { kind: 'stack', direction: 'vertical', children: [current, current] }
    }
    return current
  })()
  assert.match(resultOf(sharedDag), /node count exceeds 2048/)

  let deep: Record<string, unknown> = { kind: 'spacer', rows: 0 }
  for (let index = 0; index < 26; index += 1) {
    deep = { kind: 'stack', direction: 'vertical', children: [deep] }
  }
  assert.match(resultOf(deep), /depth exceeds 24/)

  assert.match(resultOf({ kind: 'text', spans: [{ text: 'x'.repeat(140_000) }] }), /exceeds/)
  assert.match(resultOf({ kind: 'text', spans: [{ text: '汉'.repeat(50_000) }] }), /exceeds/)

  const circular: Record<string, unknown> = { kind: 'stack', direction: 'vertical', children: [] }
  ;(circular.children as unknown[]).push(circular)
  assert.match(resultOf(circular), /circular ExtensionView reference/)

  assert.match(resultOf({ kind: 'text', spans: [{ text: 'x', tone: 'neon' }] }), /tone/)
  assert.match(resultOf({ kind: 'text', spans: [{ text: 'x', emphasis: 'blink' }] }), /emphasis/)
  assert.match(resultOf({ kind: 'stack', children: [] }), /direction/)
  assert.match(resultOf({ kind: 'bogus' }), /unsupported/)
  assert.match(resultOf({ kind: 'spacer', rows: -1 }), /spacer.rows/)
  assert.match(resultOf({ kind: 'text', spans: 'not-array' }), /spans/)
  assert.match(resultOf(null), /must be an object/)
  assert.match(resultOf([]), /must be an object/)

  const throwingGetter: Record<string, unknown> = { kind: 'text' }
  Object.defineProperty(throwingGetter, 'spans', {
    get() { throw new Error('schema getter boom') },
  })
  assert.match(resultOf(throwingGetter), /schema getter boom/)
  assert.match(resultOf({ kind: 'spacer', rows: 1n }), /spacer.rows/)
  assert.match(resultOf({ kind: 'text', spans: [{ text: 'x' }], toJSON: () => ({ kind: 'text', spans: [] }) }), /toJSON/)
  const spanSpoof = { text: 'x', toJSON: () => ({ text: 'y' }) }
  assert.match(resultOf({ kind: 'text', spans: [spanSpoof] }), /toJSON/)
})

test('normalizeInputEvent preserves printable Unicode and rejects control/lone-surrogate data', () => {
  assert.deepEqual(normalizeInputEvent('中文测试'), { kind: 'text', text: '中文测试' })
  assert.deepEqual(normalizeInputEvent('🚀✨'), { kind: 'text', text: '🚀✨' })
  assert.deepEqual(normalizeInputEvent('café'), { kind: 'text', text: 'café' })
  // Legacy single-byte control keys retain their semantic key identity
  // (Ctrl+A, Backspace) — the printable-run branch rejects control bytes.
  assert.deepEqual(normalizeInputEvent('\x01'), {
    kind: 'key',
    key: { key: 'a', ctrl: true, alt: false, shift: false, super: false },
  })
  assert.deepEqual(normalizeInputEvent('\x7f'), {
    kind: 'key',
    key: { key: 'backspace', ctrl: false, alt: false, shift: false, super: false },
  })
  for (const invalid of ['\x02\x03', '\u0085', '\ud800', 'ok\x1b']) {
    assert.equal(normalizeInputEvent(invalid), undefined, `rejects ${JSON.stringify(invalid)}`)
  }
})
