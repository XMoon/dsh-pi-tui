/**
 * Layer-2 companion plugin panel host orchestration: real companion-pane
 * routing reasons, single-flight/open lifecycle, commit-before-callback
 * cleanup, hostile instance isolation, dynamic catalog source and the
 * /settings configurator integration.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createPluginPanelHost,
  type CompanionPanelFullscreenLease,
  type CompanionPanelFullscreenOverlaySpec,
  type PluginPanelHost,
  type PluginPanelHostDeps,
} from '../../src/app/companion/plugin-panel-host.ts'
import {
  createDynamicCompanionPanelPluginSource,
  createCompanionPanelCatalog,
} from '../../src/app/companion/panel-registry.ts'
import { serializeDisabledPanels } from '../../src/app/companion/settings.ts'
import { createCompanionPaneController } from '../../src/app/companion/pane-controller.ts'
import type { CompanionOpenResult, CompanionOpenRouter } from '../../src/app/companion/open-router.ts'
import {
  CompanionPanelRegistry,
  type CompanionPanelHealthRef,
  type CompanionPanelOpenRequest,
  type RegisteredCompanionPanelRecord,
} from '../../src/extension/internal/companion-panel-registry.ts'
import type {
  AdvancedCompanionPanelContext,
  AdvancedCompanionPanelContribution,
  AdvancedCompanionPanelInstance,
} from '../../src/extension/advanced-types.ts'
import type { ExtensionView } from '../../src/extension/public-types.ts'
import type { PaneHostAdapter, PaneHostProbeResult } from '../../src/client/companion-pane/types.ts'
import type { TuiSettingsDoc } from '../../src/runtime/config-port.ts'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { cancellationError } from '../../src/runtime/process/tasks.ts'
import { CompanionPaneConfiguratorPage } from '../../src/tui/panels/companion-pane-configurator.ts'
import { mountEmbeddedPage, type EmbeddedPageMount } from '../support/embedded-page-harness.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const noop = (): void => {}

interface FakeOverlay {
  readonly spec: CompanionPanelFullscreenOverlaySpec
  readonly updates: ExtensionView[]
  readonly titles: string[]
  readonly events: string[]
  readonly state: { closed: boolean; closeCalls: number }
  readonly lease: CompanionPanelFullscreenLease
  emitInput(event: Parameters<NonNullable<CompanionPanelFullscreenOverlaySpec['onInput']>>[0]): void
  emitResize(width: number, height: number): void
}

function createOverlayHarness(options: {
  readonly router?: CompanionOpenRouter
  readonly events?: string[]
  readonly startClosed?: boolean
  readonly width?: number
  readonly height?: number
} = {}) {
  const overlays: FakeOverlay[] = []
  const errors: Array<{ ref: CompanionPanelHealthRef; message: string }> = []
  const clears: CompanionPanelHealthRef[] = []
  const deps: PluginPanelHostDeps = {
    router: options.router ?? {
      canSplitRight: () => false,
      open: async (spec, openOptions) => {
        await spec.openFullscreen()
        return {
          kind: 'opened-fullscreen',
          reason: openOptions?.forceFullscreen === true ? 'forced' : 'mode-fullscreen',
        }
      },
    },
    openFullscreenOverlay: (spec) => {
      const state = { closed: options.startClosed === true, closeCalls: 0 }
      const events = options.events ?? []
      const updates: ExtensionView[] = []
      const titles: string[] = []
      const overlay: FakeOverlay = {
        spec,
        updates,
        titles,
        events,
        state,
        emitInput: (event) => { spec.onInput?.(event) },
        emitResize: (width, height) => { spec.onViewportResize?.(width, height) },
        lease: {
          width: options.width ?? 80,
          height: options.height ?? 22,
          get closed() {
            return state.closed
          },
          update: (view) => {
            if (state.closed) return
            updates.push(view)
          },
          setTitle: (title) => {
            if (state.closed) return
            titles.push(title)
          },
          close: () => {
            if (state.closed) return
            state.closed = true
            state.closeCalls += 1
            events.push('lease.close')
            spec.onDismissed?.()
          },
        },
      }
      overlays.push(overlay)
      return overlay.lease
    },
    getThemeTone: () => 'dark',
    recordError: (ref, error) => {
      errors.push({
        ref,
        message: error instanceof Error ? error.message : String(error),
      })
    },
    clearError: (ref) => {
      clears.push(ref)
    },
  }
  const host = createPluginPanelHost(deps)
  return { host, deps, overlays, errors, clears }
}

function registerRecord(
  registry: CompanionPanelRegistry,
  create: AdvancedCompanionPanelContribution['create'],
  options: { id?: string; stableOwner?: string; slotClass?: 'readonly-inspector' | 'interactive'; order?: number } = {},
): RegisteredCompanionPanelRecord {
  const stableOwner = options.stableOwner ?? 'acme'
  const id = options.id ?? 'panel'
  return registry.register({
    id,
    label: `Panel ${id}`,
    slotClass: options.slotClass ?? 'readonly-inspector',
    order: options.order ?? 10,
    create,
    owner: `1:${stableOwner}`,
    stableOwner,
  })
}

function requestFor(record: RegisteredCompanionPanelRecord): CompanionPanelOpenRequest {
  return {
    record,
    healthRef: {
      slot: 'advanced.companion.panel',
      id: record.descriptor.panelId,
      owner: record.owner,
    },
  }
}

function textView(text: string): ExtensionView {
  return { kind: 'text', spans: [{ text }] }
}

async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 64; index += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  assert.ok(predicate(), 'condition did not settle within bounded microtasks')
}

function minimalController(options: {
  readonly available: boolean
  readonly columns?: number
  readonly doc: Partial<TuiSettingsDoc>
}): ReturnType<typeof createCompanionPaneController> {
  const probeResult: PaneHostProbeResult = {
    host: 'wezterm',
    tier: 'terminal',
    anchorPaneId: 'anchor',
    capabilities: {
      supportsSizePercent: true,
      supportsSplitFromAnchor: true,
      supportsInPlaceReplace: false,
      supportsNoFocus: true,
    },
  }
  const adapter: PaneHostAdapter = {
    id: 'wezterm',
    tier: 'terminal',
    matchesEnvironment: () => true,
    probe: async () => options.available ? probeResult : undefined,
    split: async () => { throw new Error('split must not run for a plugin panel without a relay') },
    isAlive: async () => true,
    focus: async () => {},
    close: async () => {},
  }
  let doc: TuiSettingsDoc = {
    theme: 'dark',
    iconStyle: 'symbols',
    footer: 'default',
    fullscreen: 'off',
    busyEnter: 'queue',
    localShellSandbox: 'bypass',
    homeEndKeys: 'input',
    displayPreset: 'regular',
    progressUpdates: 'milestones',
    gitAttribution: 'off',
    responseStyle: 'default',
    notificationMode: 'unfocused',
    notificationMethod: 'auto',
    terminalProgress: 'auto',
    wheelScrollLines: '1',
    companionOpenMode: 'auto',
    companionHost: 'auto',
    companionMinColumns: '120',
    companionSplitPercent: '45',
    companionDisabledPanels: '',
    ...options.doc,
  }
  const diag: Diag = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    dispose: noop,
  }
  return createCompanionPaneController({
    adapters: [adapter],
    env: {},
    columns: () => options.columns ?? 140,
    tuiSettings: {
      get: () => doc,
      replace: (next) => { doc = next },
    },
    buildArgv: () => ['companion'],
    diag,
  })
}

test('real companion controller produces all six opened-fullscreen reasons', async () => {
  const scenarios: Array<{
    readonly name: string
    readonly reason: 'forced' | 'mode-fullscreen' | 'panel-disabled' | 'narrow' | 'no-host' | 'split-failed'
    readonly available: boolean
    readonly columns?: number
    readonly doc: Partial<TuiSettingsDoc>
    readonly forceFullscreen?: boolean
  }> = [
    { name: 'forced', reason: 'forced', available: true, forceFullscreen: true, doc: { companionOpenMode: 'auto' } },
    { name: 'mode-fullscreen', reason: 'mode-fullscreen', available: true, doc: { companionOpenMode: 'fullscreen' } },
    {
      name: 'panel-disabled', reason: 'panel-disabled', available: true,
      doc: { companionOpenMode: 'split', companionDisabledPanels: 'ext:acme/panel' },
    },
    {
      name: 'narrow', reason: 'narrow', available: true, columns: 80,
      doc: { companionOpenMode: 'auto', companionMinColumns: '120' },
    },
    { name: 'no-host', reason: 'no-host', available: false, doc: { companionOpenMode: 'split', companionHost: 'wezterm' } },
    {
      name: 'split-failed', reason: 'split-failed', available: true,
      doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
    },
  ]
  for (const scenario of scenarios) {
    const controller = minimalController({
      available: scenario.available,
      ...(scenario.columns === undefined ? {} : { columns: scenario.columns }),
      doc: scenario.doc,
    })
    const { host, overlays, errors } = createOverlayHarness({ router: controller })
    const registry = new CompanionPanelRegistry()
    const record = registerRecord(registry, () => ({
      initialView: textView(scenario.name),
      dispose: noop,
    }))
    try {
      const result = await host.openPanel({
        ...requestFor(record),
        ...(scenario.forceFullscreen === true ? { options: { forceFullscreen: true } } : {}),
      })
      assert.deepEqual(result, { kind: 'opened-fullscreen', reason: scenario.reason }, scenario.name)
      assert.equal(overlays.length, 1, scenario.name)
      assert.equal(errors.length, 0, scenario.name)
      assert.equal(overlays[0]?.updates.length, 1, scenario.name)
    } finally {
      host.dispose()
      controller.dispose()
    }
  }
})

test('inFlightOpens deduplicates concurrent opens and dispose aborts a pending open', async () => {
  const pending: Array<{ options: { signal?: AbortSignal } | undefined }> = []
  const router: CompanionOpenRouter = {
    canSplitRight: () => false,
    open: async (spec, options) => {
      await spec.openFullscreen()
      return await new Promise<CompanionOpenResult>((resolve, reject) => {
        pending.push({ options })
        options?.signal?.addEventListener('abort', () => reject(cancellationError('aborted')), { once: true })
      })
    },
  }
  const { host, overlays } = createOverlayHarness({ router })
  const registry = new CompanionPanelRegistry()
  let ctx: AdvancedCompanionPanelContext | undefined
  let disposed = 0
  const record = registerRecord(registry, (createdCtx) => {
    ctx = createdCtx
    return {
      initialView: textView('pending'),
      dispose: () => { disposed += 1 },
    }
  })
  const first = host.openPanel(requestFor(record))
  await flushUntil(() => pending.length === 1)
  assert.equal(ctx !== undefined, true)
  assert.deepEqual(await host.openPanel(requestFor(record)), { kind: 'deduped-in-flight' })
  host.dispose()
  assert.deepEqual(await first, { kind: 'failed', reason: 'disposed' })
  assert.equal(overlays.length, 1)
  assert.equal(overlays[0]?.lease.closed, true)
  assert.equal(disposed, 1)
})

test('pre-create closed lease and mid-create TuiApp dispose settle disposed', async () => {
  {
    const registry = new CompanionPanelRegistry()
    let createCalls = 0
    const record = registerRecord(registry, () => {
      createCalls += 1
      return { initialView: textView('never') }
    })
    const { host } = createOverlayHarness({ startClosed: true })
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'failed', reason: 'disposed' })
    assert.equal(createCalls, 0)
    host.dispose()
  }
  {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    const record = registerRecord(registry, () => {
      overlays[0]!.lease.close()
      return {
        initialView: textView('race'),
        dispose: () => { disposed += 1 },
      }
    })
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'failed', reason: 'disposed' })
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.equal(errors.length, 0)
    host.dispose()
  }
})

test('synchronous ctx.close inside create closes before instance.dispose and skips initialView commit', async () => {
  const events: string[] = []
  const { host, overlays, errors } = createOverlayHarness({ events })
  const registry = new CompanionPanelRegistry()
  const record = registerRecord(registry, (ctx) => {
    ctx.close()
    ctx.update(textView('during create'))
    ctx.setTitle('during create')
    return {
      initialView: textView('ignored initial view'),
      dispose: () => { events.push('instance.dispose') },
    }
  })
  const result = await host.openPanel(requestFor(record))
  assert.deepEqual(result, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.equal(overlays[0]?.lease.closed, true)
  assert.equal(overlays[0]?.state.closeCalls, 1)
  assert.equal(overlays[0]?.updates.length, 0)
  assert.equal(overlays[0]?.titles.length, 0)
  assert.deepEqual(events, ['lease.close', 'instance.dispose'])
  assert.equal(errors.length, 0)
  host.dispose()
})

test('non-object create returns fail closed with a health error and close the lease', async () => {
  for (const created of [null, undefined, 42, 'not-an-object']) {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    const record = registerRecord(registry, () => created as never)
    const result = await host.openPanel(requestFor(record))
    assert.equal(result.kind, 'failed')
    if (result.kind === 'failed') {
      assert.equal(result.reason, 'create-failed')
      assert.match(result.message ?? '', /must return an object/)
    }
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(errors.length, 1)
    host.dispose()
  }
})

test('initialView getter throw and invalid initialView close before dispose and record health', async () => {
  {
    const events: string[] = []
    const { host, overlays, errors } = createOverlayHarness({ events })
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    const record = registerRecord(registry, () => {
      const instance = {
        get initialView(): ExtensionView {
          throw new Error('initialView boom')
        },
        dispose: () => {
          disposed += 1
          events.push('instance.dispose')
        },
      } as AdvancedCompanionPanelInstance
      return instance
    })
    const result = await host.openPanel(requestFor(record))
    assert.equal(result.kind, 'failed')
    if (result.kind === 'failed') {
      assert.equal(result.reason, 'create-failed')
      assert.equal(result.message, 'initialView boom')
    }
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.deepEqual(events, ['lease.close', 'instance.dispose'])
    assert.equal(errors.length, 1)
    host.dispose()
  }
  {
    const events: string[] = []
    const { host, overlays, errors } = createOverlayHarness({ events })
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    const record = registerRecord(registry, () => ({
      initialView: { kind: 'bogus' } as never,
      dispose: () => {
        disposed += 1
        events.push('instance.dispose')
      },
    }))
    const result = await host.openPanel(requestFor(record))
    assert.equal(result.kind, 'failed')
    if (result.kind === 'failed') {
      assert.equal(result.reason, 'create-failed')
      assert.match(result.message ?? '', /unsupported/)
    }
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.deepEqual(events, ['lease.close', 'instance.dispose'])
    assert.equal(errors.length, 1)
    host.dispose()
  }
})

test('hostile dispose getter is isolated after the disposal latch is set', async () => {
  const events: string[] = []
  const { host, overlays, errors } = createOverlayHarness({ events })
  const registry = new CompanionPanelRegistry()
  const record = registerRecord(registry, (ctx) => {
    ctx.close()
    const instance = {
      initialView: textView('hostile dispose'),
      get dispose(): () => void {
        throw new Error('dispose getter boom')
      },
    }
    return instance as AdvancedCompanionPanelInstance
  })
  const result = await host.openPanel(requestFor(record))
  assert.deepEqual(result, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.equal(overlays[0]?.state.closeCalls, 1)
  assert.equal(errors.length, 1)
  assert.equal(errors[0]?.message, 'dispose getter boom')
  host.dispose()
})

test('initialView and validation getter self-close, unregistration and host dispose settle correctly', async () => {
  {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    const record = registerRecord(registry, (ctx) => ({
      get initialView(): ExtensionView {
        ctx.close()
        ctx.update(textView('in getter'))
        ctx.setTitle('in getter')
        return textView('ignored getter view')
      },
      dispose: () => { disposed += 1 },
    }))
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.equal(overlays[0]?.updates.length, 0)
    assert.equal(overlays[0]?.titles.length, 0)
    assert.equal(errors.length, 0)
    host.dispose()
  }
  {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    const record = registerRecord(registry, () => ({
      get initialView(): ExtensionView {
        host.closePanel('ext:acme/panel', record.registrationGeneration, 'disposed')
        return { kind: 'bogus' } as never
      },
      dispose: () => { disposed += 1 },
    }))
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'failed', reason: 'disposed' })
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.equal(errors.length, 0, 'registration disposal wins over the stale validation failure')
    host.dispose()
  }
  {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    const record = registerRecord(registry, () => ({
      get initialView(): ExtensionView {
        host.dispose()
        return textView('ignored after host dispose')
      },
      dispose: () => { disposed += 1 },
    }))
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'failed', reason: 'disposed' })
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.equal(errors.length, 0)
    assert.deepEqual(await host.openPanel(requestFor(record)), { kind: 'failed', reason: 'disposed' })
  }
  {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    const record = registerRecord(registry, (ctx) => ({
      get initialView(): ExtensionView {
        return {
          kind: 'text',
          spans: [{
            get text(): string {
              ctx.close()
              return 'nested close'
            },
          }],
        }
      },
      dispose: () => { disposed += 1 },
    }))
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.equal(overlays[0]?.updates.length, 0)
    assert.equal(errors.length, 0)
    host.dispose()
  }
  {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    const record = registerRecord(registry, () => ({
      get initialView(): ExtensionView {
        return {
          kind: 'text',
          spans: [{
            get text(): string {
              host.dispose()
              throw new Error('nested validation boom')
            },
          }],
        }
      },
      dispose: () => { disposed += 1 },
    }))
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'failed', reason: 'disposed' })
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.equal(errors.length, 0)
  }
})

test('live ctx.update validation reads are fenced against synchronous close/dispose', async () => {
  const { host, overlays, errors } = createOverlayHarness()
  const registry = new CompanionPanelRegistry()
  let ctx: AdvancedCompanionPanelContext | undefined
  let record: RegisteredCompanionPanelRecord | undefined
  record = registerRecord(registry, (createdCtx) => {
    ctx = createdCtx
    return { initialView: textView('initial'), dispose: noop }
  })
  assert.equal((await host.openPanel(requestFor(record))).kind, 'opened-fullscreen')
  assert.equal(overlays[0]?.updates.length, 1)
  const updatesBefore = overlays[0]!.updates.length
  ctx!.update({
    kind: 'text',
    spans: [{
      get text(): string {
        host.closePanel(record!.descriptor.panelId, record!.registrationGeneration, 'disposed')
        return 'should not render'
      },
    }],
  })
  assert.equal(overlays[0]?.lease.closed, true)
  assert.equal(overlays[0]?.updates.length, updatesBefore)
  assert.equal(errors.length, 0)
  host.dispose()
})

test('concurrent closePanel or dispose during create never inserts a dead active entry', async () => {
  for (const action of ['closePanel', 'dispose'] as const) {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    let firstCreate = true
    const record = registerRecord(registry, () => {
      if (firstCreate) {
        firstCreate = false
        if (action === 'closePanel') {
          host.closePanel('ext:acme/panel', record.registrationGeneration, 'disposed')
        } else {
          host.dispose()
        }
      }
      return {
        initialView: textView(`race ${action}`),
        dispose: () => { disposed += 1 },
      }
    })
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'failed', reason: 'disposed' })
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(disposed, 1)
    assert.equal(errors.length, 0)
    if (action === 'closePanel') {
      const second = await host.openPanel(requestFor(record))
      assert.deepEqual(second, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
      assert.equal(overlays.length, 2)
    } else {
      assert.deepEqual(await host.openPanel(requestFor(record)), { kind: 'failed', reason: 'disposed' })
      assert.equal(overlays.length, 1)
    }
    host.dispose()
  }
})

test('ctx update/setTitle during create and after close are inert; live updates are sanitized clones', async () => {
  const { host, overlays, errors, clears } = createOverlayHarness()
  const registry = new CompanionPanelRegistry()
  let ctx: AdvancedCompanionPanelContext | undefined
  let record: RegisteredCompanionPanelRecord | undefined
  let initialObject: { kind: 'text'; spans: Array<{ text: string; tone: 'primary' }> } | undefined
  record = registerRecord(registry, (createdCtx) => {
    ctx = createdCtx
    const initial = {
      kind: 'text' as const,
      spans: [{ text: 'initial', tone: 'primary' as const }],
    }
    initialObject = initial
    ctx.update(textView('during create'))
    ctx.setTitle('during create')
    return {
      get initialView() {
        return initial
      },
      dispose: noop,
    }
  })
  const result = await host.openPanel(requestFor(record))
  assert.deepEqual(result, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.equal(overlays[0]?.updates.length, 1)
  assert.equal(overlays[0]?.titles.length, 0)
  const committed = overlays[0]!.updates[0] as Extract<ExtensionView, { kind: 'text' }>
  assert.equal(committed.spans[0]?.text, 'initial')
  assert.notEqual(committed, undefined)
  ;(initialObject!.spans[0] as { text: string }).text = 'mutated initial'
  assert.equal(committed.spans[0]?.text, 'initial', 'initialView is committed as a sanitized clone')

  const live = {
    kind: 'text' as const,
    spans: [{ text: 'live', tone: 'success' as const }],
  }
  ctx!.update(live)
  assert.equal(overlays[0]?.updates.length, 2)
  assert.equal(clears.length, 2, 'a valid live update clears its health record')
  const liveCommitted = overlays[0]!.updates[1] as Extract<ExtensionView, { kind: 'text' }>
  assert.equal(liveCommitted.spans[0]?.text, 'live')
  ;(live.spans[0] as { text: string }).text = 'mutated after update'
  assert.equal(liveCommitted.spans[0]?.text, 'live')

  ctx!.update({ kind: 'bogus' } as never)
  assert.equal(overlays[0]?.updates.length, 2)
  assert.equal(errors.length, 1)
  assert.equal(overlays[0]?.titles.length, 0)
  assert.equal(clears.length, 2)
  ctx!.update(textView('recovered'))
  assert.equal(overlays[0]?.updates.length, 3)
  assert.equal(errors.length, 1)
  assert.equal(clears.length, 3)
  assert.deepEqual(clears.at(-1), {
    slot: 'advanced.companion.panel',
    id: record.descriptor.panelId,
    owner: record.owner,
  }, 'a successful live update clears the prior health failure')

  host.closePanel(record.descriptor.panelId, record.registrationGeneration, 'plugin-unloaded')
  assert.equal(overlays[0]?.lease.closed, true)
  ctx!.update({ kind: 'bogus' } as never)
  ctx!.setTitle('after close')
  assert.equal(errors.length, 1, 'post-close invalid update is inert and never pollutes health')
  assert.equal(overlays[0]?.titles.length, 0)
  host.dispose()
})

test('replacement defers the old plugin dispose so a newer nested open stays on top', async () => {
  const events: string[] = []
  const { host, overlays } = createOverlayHarness({ events })
  const registry = new CompanionPanelRegistry()
  let createCount = 0
  let nestedOpen: Promise<unknown> | undefined
  const recordB = registerRecord(registry, () => {
    events.push('create-b')
    return {
      initialView: textView('panel b'),
      dispose: () => { events.push('dispose-b') },
    }
  }, { id: 'b' })
  const recordA = registerRecord(registry, () => {
    createCount += 1
    const number = createCount
    events.push(`create-a-${number}`)
    return {
      initialView: textView(`panel a ${number}`),
      dispose: () => {
        events.push(`dispose-a-${number}`)
        if (number === 1) nestedOpen = host.openPanel(requestFor(recordB))
      },
    }
  }, { id: 'a' })
  assert.deepEqual(await host.openPanel(requestFor(recordA)), { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.deepEqual(await host.openPanel(requestFor(recordA)), { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  await flushUntil(() => nestedOpen !== undefined && overlays.length === 3)
  await nestedOpen
  assert.deepEqual(overlays.map(overlay => overlay.spec.title), ['Panel a', 'Panel a', 'Panel b'])
  assert.equal(overlays[0]?.lease.closed, true)
  assert.equal(overlays[1]?.lease.closed, false)
  assert.equal(overlays[2]?.lease.closed, false)
  assert.deepEqual(events, [
    'create-a-1',
    'lease.close',
    'create-a-2',
    'dispose-a-1',
    'create-b',
  ])
  host.dispose()
  assert.equal(events.filter(event => event === 'dispose-b').length, 1)
})

test('an aborted in-flight open does not dedupe an immediate re-registered generation', async () => {
  const pending: Array<{
    resolve: (result: CompanionOpenResult) => void
  }> = []
  const router: CompanionOpenRouter = {
    canSplitRight: () => false,
    open: async (spec, options) => {
      await spec.openFullscreen()
      return await new Promise<CompanionOpenResult>((resolve, reject) => {
        pending.push({ resolve })
        options?.signal?.addEventListener('abort', () => reject(cancellationError('aborted')), { once: true })
      })
    },
  }
  const { host, overlays } = createOverlayHarness({ router })
  const registry = new CompanionPanelRegistry()
  const oldRecord = registerRecord(registry, () => ({ initialView: textView('old'), dispose: noop }), { id: 'live' })
  let newDisposed = 0
  const pOld = host.openPanel(requestFor(oldRecord))
  await flushUntil(() => pending.length === 1)
  host.closePanel(oldRecord.descriptor.panelId, oldRecord.registrationGeneration, 'plugin-unloaded')
  registry.unregister(oldRecord.descriptor.panelId, oldRecord.registrationGeneration)
  const newRecord = registerRecord(registry, () => ({
    initialView: textView('new'),
    dispose: () => { newDisposed += 1 },
  }), { id: 'live' })
  const pNew = host.openPanel(requestFor(newRecord))
  await flushUntil(() => pending.length === 2)
  assert.deepEqual(await pOld, { kind: 'failed', reason: 'disposed' })
  pending[1]!.resolve({ kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.deepEqual(await pNew, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.equal(overlays.length, 2)
  assert.equal(overlays[1]?.lease.closed, false)
  host.dispose()
  assert.equal(newDisposed, 1)
})

test('superseding a non-aborted stale-generation in-flight open aborts it and prevents late mount', async () => {
  const gates: Array<() => void> = []
  const signals: Array<AbortSignal | undefined> = []
  const router: CompanionOpenRouter = {
    canSplitRight: () => false,
    open: async (spec, options) => {
      signals.push(options?.signal)
      await new Promise<void>((resolve) => { gates.push(resolve) })
      await spec.openFullscreen()
      return { kind: 'opened-fullscreen', reason: 'mode-fullscreen' }
    },
  }
  const { host, overlays } = createOverlayHarness({ router })
  const registry = new CompanionPanelRegistry()
  const oldRecord = registerRecord(registry, () => ({ initialView: textView('old'), dispose: noop }), { id: 'live' })
  const pOld = host.openPanel(requestFor(oldRecord))
  await flushUntil(() => gates.length === 1)
  registry.unregister(oldRecord.descriptor.panelId, oldRecord.registrationGeneration)
  const newRecord = registerRecord(registry, () => ({ initialView: textView('new'), dispose: noop }), { id: 'live' })
  const pNew = host.openPanel(requestFor(newRecord))
  await flushUntil(() => gates.length === 2)
  assert.equal(signals[0]?.aborted, true, 'superseding a stale generation aborts its old signal')
  assert.equal(signals[1]?.aborted, false)
  gates[0]!()
  assert.deepEqual(await pOld, { kind: 'failed', reason: 'disposed' })
  assert.equal(overlays.length, 0, 'the stale generation cannot mount after abort')
  gates[1]!()
  assert.deepEqual(await pNew, { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.equal(overlays.length, 1)
  assert.equal(overlays[0]?.lease.closed, false)
  host.dispose()
})

test('throwing create records health, closes the overlay and settles create-failed', async () => {
  const { host, overlays, errors } = createOverlayHarness()
  const registry = new CompanionPanelRegistry()
  const record = registerRecord(registry, () => { throw new Error('create boom') })
  const result = await host.openPanel(requestFor(record))
  assert.equal(result.kind, 'failed')
  if (result.kind === 'failed') {
    assert.equal(result.reason, 'create-failed')
    assert.equal(result.message, 'create boom')
  }
  assert.equal(overlays[0]?.lease.closed, true)
  assert.equal(errors.length, 1)
  assert.equal(errors[0]?.message, 'create boom')
  host.dispose()
})

test('create that disposes and then throws settles disposed rather than create-failed', async () => {
  for (const action of ['closePanel', 'hostDispose', 'leaseClose'] as const) {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    let record: RegisteredCompanionPanelRecord | undefined
    record = registerRecord(registry, () => {
      if (action === 'closePanel') {
        host.closePanel(record!.descriptor.panelId, record!.registrationGeneration, 'disposed')
      } else if (action === 'hostDispose') {
        host.dispose()
      } else {
        overlays[0]!.lease.close()
      }
      throw new Error(`throwing after ${action}`)
    })
    const result = await host.openPanel(requestFor(record))
    assert.deepEqual(result, { kind: 'failed', reason: 'disposed' }, action)
    assert.equal(overlays[0]?.lease.closed, true, action)
    assert.equal(errors.length, 0, `${action}: disposal wins over stale create failure`)
    host.dispose()
  }
})

test('closePanel and dispose isolate throwing instance dispose across sibling entries', async () => {
  {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    const throws = registerRecord(registry, () => ({
      initialView: textView('throws'),
      dispose: () => { throw new Error('dispose boom') },
    }), { id: 'throws' })
    const count = { disposed: 0 }
    const sibling = registerRecord(registry, () => ({
      initialView: textView('sibling'),
      dispose: () => { count.disposed += 1 },
    }), { id: 'sibling' })
    assert.equal((await host.openPanel(requestFor(throws))).kind, 'opened-fullscreen')
    assert.equal((await host.openPanel(requestFor(sibling))).kind, 'opened-fullscreen')
    assert.equal(overlays.length, 2)
    host.closePanel('ext:acme/throws', throws.registrationGeneration, 'disposed')
    assert.equal(overlays[0]?.lease.closed, true)
    assert.equal(overlays[1]?.lease.closed, false, 'closePanel matches only its panelId')
    assert.equal(errors.length, 1)
    host.closePanel('ext:acme/sibling', sibling.registrationGeneration, 'disposed')
    assert.equal(count.disposed, 1)
    host.dispose()
  }
  {
    const { host, overlays, errors } = createOverlayHarness()
    const registry = new CompanionPanelRegistry()
    const throws = registerRecord(registry, () => ({
      initialView: textView('throws'),
      dispose: () => { throw new Error('dispose boom two') },
    }), { id: 'throws' })
    const count = { disposed: 0 }
    const sibling = registerRecord(registry, () => ({
      initialView: textView('sibling'),
      dispose: () => { count.disposed += 1 },
    }), { id: 'sibling' })
    await host.openPanel(requestFor(throws))
    await host.openPanel(requestFor(sibling))
    host.dispose()
    assert.equal(overlays.every(overlay => overlay.lease.closed), true)
    assert.equal(count.disposed, 1)
    assert.equal(errors.length, 1)
  }
})

test('dispose isolates a throwing abort from sibling in-flight opens', async () => {
  const pending: Array<{ signal?: AbortSignal }> = []
  const router: CompanionOpenRouter = {
    canSplitRight: () => false,
    open: async (spec, options) => {
      await spec.openFullscreen()
      return await new Promise<CompanionOpenResult>((resolve, reject) => {
        pending.push({ signal: options?.signal })
        options?.signal?.addEventListener('abort', () => reject(cancellationError('aborted')), { once: true })
      })
    },
  }
  const { host, overlays } = createOverlayHarness({ router })
  const registry = new CompanionPanelRegistry()
  const first = registerRecord(registry, () => ({ initialView: textView('one') }), { id: 'one' })
  const second = registerRecord(registry, () => ({ initialView: textView('two') }), { id: 'two' })
  const p1 = host.openPanel(requestFor(first))
  const p2 = host.openPanel(requestFor(second))
  await flushUntil(() => pending.length === 2)
  const originalAbort = AbortController.prototype.abort
  let calls = 0
  AbortController.prototype.abort = function patchedAbort(this: AbortController): void {
    calls += 1
    originalAbort.call(this)
    if (calls === 1) throw new Error('abort listener boom')
  }
  try {
    host.dispose()
  } finally {
    AbortController.prototype.abort = originalAbort
  }
  assert.equal(calls, 2)
  assert.deepEqual(await p1, { kind: 'failed', reason: 'disposed' })
  assert.deepEqual(await p2, { kind: 'failed', reason: 'disposed' })
  assert.equal(overlays.every(overlay => overlay.lease.closed), true)
})

test('single-instance replacement closes old overlay before mounting the new one and defers old dispose', async () => {
  const events: string[] = []
  const { host, overlays } = createOverlayHarness({ events })
  const registry = new CompanionPanelRegistry()
  let createCount = 0
  const record = registerRecord(registry, () => {
    createCount += 1
    const number = createCount
    events.push(`create-${number}`)
    return {
      initialView: textView(`instance ${number}`),
      dispose: () => { events.push(`dispose-${number}`) },
    }
  })
  assert.deepEqual(await host.openPanel(requestFor(record)), { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.deepEqual(await host.openPanel(requestFor(record)), { kind: 'opened-fullscreen', reason: 'mode-fullscreen' })
  assert.equal(overlays.length, 2)
  assert.equal(overlays[0]?.lease.closed, true)
  assert.equal(overlays[1]?.lease.closed, false)
  assert.deepEqual(events, [
    'create-1',
    'lease.close',
    'create-2',
    'dispose-1',
  ])
  host.dispose()
})

test('dynamic plugin source is generation-safe and notifies catalog subscribers on late attach and detach', () => {
  const registryA = new CompanionPanelRegistry()
  registerRecord(registryA, () => ({ initialView: textView('a') }), { id: 'alpha', stableOwner: 'acme' })
  const registryB = new CompanionPanelRegistry()
  registerRecord(registryB, () => ({ initialView: textView('b') }), { id: 'beta', stableOwner: 'acme' })
  const dynamic = createDynamicCompanionPanelPluginSource()
  const catalog = createCompanionPanelCatalog(dynamic)
  let notifications = 0
  const unsubscribe = catalog.subscribe(() => { notifications += 1 })

  const releaseA = dynamic.attach(registryA)
  assert.deepEqual(catalog.list().map(panel => panel.panelId), [
    'terminal', 'job', 'subagent', 'side', 'ext:acme/alpha',
  ])
  assert.ok(notifications >= 1)
  const releaseB = dynamic.attach(registryB)
  assert.deepEqual(catalog.list().map(panel => panel.panelId), [
    'terminal', 'job', 'subagent', 'side', 'ext:acme/beta',
  ])
  const beforeStale = notifications
  releaseA()
  assert.equal(notifications, beforeStale, 'stale release is a generation-guarded no-op')
  assert.equal(catalog.get('ext:acme/beta')?.label, 'Panel beta')
  releaseB()
  assert.deepEqual(catalog.list().map(panel => panel.panelId), ['terminal', 'job', 'subagent', 'side'])
  assert.equal(catalog.get('ext:acme/beta'), undefined)
  unsubscribe()
})

test('/settings configurator renders live plugin panels, serializes disable toggles and reconciles stale overrides', async () => {
  const registry = new CompanionPanelRegistry()
  const dynamic = createDynamicCompanionPanelPluginSource()
  const catalog = createCompanionPanelCatalog(dynamic)
  const record = registerRecord(registry, () => ({ initialView: textView('live') }), {
    id: 'live',
    stableOwner: 'acme',
    order: 5,
  })
  let doc: TuiSettingsDoc = {
    theme: 'dark',
    iconStyle: 'symbols',
    footer: 'default',
    fullscreen: 'off',
    busyEnter: 'queue',
    localShellSandbox: 'bypass',
    homeEndKeys: 'input',
    displayPreset: 'regular',
    progressUpdates: 'milestones',
    gitAttribution: 'off',
    responseStyle: 'default',
    notificationMode: 'unfocused',
    notificationMethod: 'auto',
    terminalProgress: 'auto',
    wheelScrollLines: '1',
    companionOpenMode: 'auto',
    companionHost: 'auto',
    companionMinColumns: '120',
    companionSplitPercent: '45',
    companionDisabledPanels: '',
  }
  const vt = new VirtualTerminal(120, 32)
  let mount: EmbeddedPageMount | undefined
  const tasks: Promise<void>[] = []
  const commits: Array<{ field: string; value: string }> = []
  const page = new CompanionPaneConfiguratorPage({
    companion: {
      catalog,
      isAvailable: () => true,
      probeStatus: () => ({ hostSetting: 'auto', state: 'idle' }),
      warmProbe: async () => undefined,
      subscribeProbeChange: () => () => {},
    },
    readDocument: () => doc,
    commit: async (field, value) => {
      commits.push({ field, value })
      if (field === 'companion-disabled-panels') doc = { ...doc, companionDisabledPanels: value }
      return { outcome: 'verified', verifiedValue: value }
    },
    runOwned: (_label, task, onError) => {
      tasks.push(task().catch((error: unknown) => { onError?.(error) }))
    },
    requestRender: () => { mount?.requestRender() },
    done: noop,
    onAuthoritativeChange: noop,
  })
  mount = mountEmbeddedPage(vt, page)
  try {
    const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '')
    await vt.waitForRender()
    assert.equal(strip(vt.getViewport().join('\n')).includes('Panel live'), false)

    // Late attach makes the already-registered panel visible without a remount.
    const release = dynamic.attach(registry)
    await vt.waitForRender()
    let view = strip(vt.getViewport().join('\n'))
    assert.ok(view.includes('Panel live'), `plugin panel missing from configurator:\n${view}`)

    for (let step = 0; step < 8; step += 1) {
      vt.sendInput('\x1b[B')
      await vt.waitForRender()
    }
    vt.sendInput(' ')
    await vt.waitForRender()
    await Promise.all(tasks.splice(0))
    assert.deepEqual(commits.at(-1), {
      field: 'companion-disabled-panels',
      value: serializeDisabledPanels([record.descriptor.panelId]),
    })

    registry.unregister(record.descriptor.panelId, record.registrationGeneration)
    await vt.waitForRender()
    view = strip(vt.getViewport().join('\n'))
    assert.ok(view.includes('Unavailable (unloaded plugin)'), `stale override missing:\n${view}`)
    assert.ok(view.includes(record.descriptor.panelId), `stale id missing:\n${view}`)

    registerRecord(registry, () => ({ initialView: textView('live again') }), {
      id: 'live',
      stableOwner: 'acme',
      order: 5,
    })
    await vt.waitForRender()
    view = strip(vt.getViewport().join('\n'))
    assert.ok(view.includes('Panel live'), `re-registered panel missing:\n${view}`)
    assert.equal(view.includes('Unavailable (unloaded plugin)'), false)
    release()
    await vt.waitForRender()
    view = strip(vt.getViewport().join('\n'))
    assert.equal(view.includes('Panel live'), false, 'detach removes the live plugin panel')
    assert.ok(view.includes('Unavailable (unloaded plugin)'))
  } finally {
    mount.close()
  }
})
