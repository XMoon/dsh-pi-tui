/**
 * Layer-2 companion plugin panel host orchestration: real companion-pane
 * routing reasons, single-flight/open lifecycle, commit-before-callback
 * cleanup, hostile instance isolation, dynamic catalog source and the
 * /settings configurator integration.
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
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
import type {
  CompanionOpenResult,
  CompanionOpenRouter,
} from '../../src/app/companion/open-router.ts'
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
import type {
  RemoteCompanionPanelCapability,
  RemoteCompanionPanelStream,
} from '../../src/app/application-runtime.ts'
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
  readonly companionPanel?: { readonly capability: RemoteCompanionPanelCapability; readonly diag: Diag }
  readonly onThemeChanged?: (listener: () => void) => () => void
  readonly getThemeTone?: () => 'dark' | 'light'
  readonly clientAttachTtlMs?: number
  readonly frameBatchMs?: number
  readonly openTimeoutMs?: number
  readonly closeTimeoutMs?: number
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
    getThemeTone: options.getThemeTone ?? (() => 'dark'),
    ...(options.companionPanel === undefined ? {} : { companionPanel: options.companionPanel }),
    ...(options.onThemeChanged === undefined ? {} : { onThemeChanged: options.onThemeChanged }),
    ...(options.clientAttachTtlMs === undefined ? {} : { clientAttachTtlMs: options.clientAttachTtlMs }),
    ...(options.frameBatchMs === undefined ? {} : { frameBatchMs: options.frameBatchMs }),
    ...(options.openTimeoutMs === undefined ? {} : { openTimeoutMs: options.openTimeoutMs }),
    ...(options.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: options.closeTimeoutMs }),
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

// ── Companion pane relay path (Option A) ───────────────────────────────────

const TEST_CHANNEL_ID = '0123456789abcdef0123456789abcdef'

function createDiagRecorder(): {
  readonly diag: Diag
  readonly warnings: Array<{ readonly message: string; readonly fields?: Record<string, unknown> }>
} {
  const warnings: Array<{ readonly message: string; readonly fields?: Record<string, unknown> }> = []
  const diag: Diag = {
    debug: noop,
    info: noop,
    warn: (message, fields) => {
      warnings.push({ message, ...(fields === undefined ? {} : { fields }) })
    },
    error: noop,
    dispose: noop,
  }
  return { diag, warnings }
}

interface TestStreamHandle {
  readonly handle: RemoteCompanionPanelStream
  readonly push: (event: unknown) => void
  readonly end: () => void
  readonly fail: (error: unknown) => void
  readonly isDisposed: () => boolean
}

function createTestStream(signal: AbortSignal, events: string[] = []): TestStreamHandle {
  type Item =
    | { readonly kind: 'value'; readonly value: unknown }
    | { readonly kind: 'done' }
    | { readonly kind: 'error'; readonly error: unknown }
  const items: Item[] = []
  let wake: (() => void) | undefined
  let disposed = false
  const notify = (): void => {
    const current = wake
    wake = undefined
    current?.()
  }
  const handle: RemoteCompanionPanelStream = {
    dispose: () => {
      if (disposed) return
      disposed = true
      events.push('watch.dispose')
      notify()
    },
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<unknown>> => {
        for (;;) {
          const next = items.shift()
          if (next !== undefined) {
            if (next.kind === 'value') return { done: false, value: next.value }
            if (next.kind === 'error') throw next.error
            return { done: true, value: undefined }
          }
          if (disposed || signal.aborted) return { done: true, value: undefined }
          await new Promise<void>(resolve => { wake = resolve })
        }
      },
    }),
  }
  signal.addEventListener('abort', () => {
    events.push('watch.abort')
    notify()
  }, { once: true })
  return {
    handle,
    push: (event) => {
      if (disposed) return
      items.push({ kind: 'value', value: event })
      notify()
    },
    end: () => {
      items.push({ kind: 'done' })
      notify()
    },
    fail: (error) => {
      items.push({ kind: 'error', error })
      notify()
    },
    isDisposed: () => disposed,
  }
}

type CapabilityArgs<Method extends keyof RemoteCompanionPanelCapability> =
  Parameters<RemoteCompanionPanelCapability[Method]>
type CapabilityReturn<Method extends keyof RemoteCompanionPanelCapability> =
  ReturnType<RemoteCompanionPanelCapability[Method]>

function createFakePanelCapability(options: {
  readonly events?: string[]
  readonly openChannel?: (
    ...args: CapabilityArgs<'openChannel'>
  ) => CapabilityReturn<'openChannel'>
  readonly publishFrame?: (
    ...args: CapabilityArgs<'publishFrame'>
  ) => CapabilityReturn<'publishFrame'>
  readonly closeChannel?: (
    ...args: CapabilityArgs<'closeChannel'>
  ) => CapabilityReturn<'closeChannel'>
} = {}) {
  const calls = {
    openChannel: [] as Array<{ readonly spec: CapabilityArgs<'openChannel'>[0]; readonly signal?: AbortSignal }>,
    publishFrame: [] as Array<{
      readonly channelId: string
      readonly seq: number
      readonly frame: ExtensionView
      readonly title: string | undefined
      readonly themeTone: 'dark' | 'light' | undefined
      readonly signal?: AbortSignal
    }>,
    closeChannel: [] as Array<{
      readonly channelId: string
      readonly reason: string
      readonly signal?: AbortSignal
    }>,
    watchEvents: [] as Array<{ readonly channelId: string; readonly signal?: AbortSignal }>,
  }
  const streams: TestStreamHandle[] = []
  let nextChannel = 1
  const capability: RemoteCompanionPanelCapability = {
    openChannel: async (spec, signal) => {
      calls.openChannel.push({ spec, ...(signal === undefined ? {} : { signal }) })
      if (options.openChannel !== undefined) return await options.openChannel(spec, signal)
      const suffix = nextChannel.toString(16).padStart(32 - 2, '0')
      nextChannel += 1
      return { ok: true, value: { ok: true, channelId: `c0${suffix}` } }
    },
    publishFrame: async (channelId, seq, frame, title, themeTone, signal) => {
      calls.publishFrame.push({
        channelId,
        seq,
        frame,
        title,
        themeTone,
        ...(signal === undefined ? {} : { signal }),
      })
      if (options.publishFrame !== undefined) {
        return await options.publishFrame(channelId, seq, frame, title, themeTone, signal)
      }
      return { ok: true, value: { ok: true, accepted: true } }
    },
    closeChannel: async (channelId, reason, signal) => {
      calls.closeChannel.push({ channelId, reason, ...(signal === undefined ? {} : { signal }) })
      if (options.closeChannel !== undefined) return await options.closeChannel(channelId, reason, signal)
      return { ok: true, value: { ok: true } }
    },
    attachCompanion: () => {
      throw new Error('attachCompanion is owned by the companion process')
    },
    sendInput: async () => ({ ok: true, value: { ok: true } }),
    watchEvents: (channelId, signal) => {
      calls.watchEvents.push({ channelId, ...(signal === undefined ? {} : { signal }) })
      const stream = createTestStream(signal ?? new AbortController().signal, options.events)
      streams.push(stream)
      return stream.handle
    },
  }
  return { capability, calls, streams }
}

function createPaneRouter(options: {
  readonly forceFullscreen?: boolean
  readonly rollbackPrepared?: boolean
  readonly evicted?: string[]
  readonly closedPanes?: string[]
} = {}): CompanionOpenRouter {
  return {
    canSplitRight: () => true,
    evict: (targetKey) => { options.evicted?.push(targetKey) },
    closePane: async (targetKey) => { options.closedPanes?.push(targetKey) },
    open: async (spec, openOptions) => {
      if (options.forceFullscreen === true || openOptions?.forceFullscreen === true) {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'forced' }
      }
      const prepared = spec.prepareSplit === undefined
        ? undefined
        : await spec.prepareSplit(openOptions?.signal ?? new AbortController().signal)
      if (prepared === undefined) {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'split-failed' }
      }
      if (options.rollbackPrepared === true) {
        await prepared.rollback()
        return { kind: 'opened-fullscreen', reason: 'split-failed' }
      }
      return { kind: 'opened-pane', host: 'fake', paneId: 'pane-1' }
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('prepareSplit postpones create until attached, publishes a sanitized first frame with the live theme, and batches theme and update republishes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let theme: 'dark' | 'light' = 'dark'
    let themeListener: (() => void) | undefined
    const diag = createDiagRecorder()
    const fake = createFakePanelCapability()
    const evicted: string[] = []
    const closedPanes: string[] = []
    const router = createPaneRouter({ evicted, closedPanes })
    const { host, overlays, errors, clears } = createOverlayHarness({
      router,
      companionPanel: { capability: fake.capability, diag: diag.diag },
      getThemeTone: () => theme,
      onThemeChanged: (listener) => {
        themeListener = listener
        return () => { themeListener = undefined }
      },
      frameBatchMs: 16,
    })
    const registry = new CompanionPanelRegistry()
    let createCalls = 0
    let ctx: AdvancedCompanionPanelContext | undefined
    let disposed = 0
    const rawInitial = {
      kind: 'text' as const,
      spans: [{ text: 'initial', tone: 'primary' as const }],
      extra: true,
    }
    const record = registerRecord(registry, (createdCtx) => {
      createCalls += 1
      ctx = createdCtx
      createdCtx.update(textView('during create'))
      createdCtx.setTitle('during create')
      return {
        get initialView() {
          return rawInitial
        },
        dispose: () => { disposed += 1 },
      }
    })
    const opening = host.openPanel(requestFor(record))
    await flushUntil(() => fake.calls.watchEvents.length === 1)
    assert.deepEqual(await opening, { kind: 'opened-pane', host: 'fake', paneId: 'pane-1' })
    assert.equal(createCalls, 0, 'create is lazy until the companion attaches')
    assert.equal(fake.calls.publishFrame.length, 0)
    assert.equal(overlays.length, 0)

    theme = 'light'
    fake.streams[0]!.push({ kind: 'attached', width: 90, height: 30 })
    await flushUntil(() => fake.calls.publishFrame.length === 1)
    assert.equal(createCalls, 1)
    assert.equal(ctx?.mode, 'companion-pane')
    assert.equal(ctx?.width, 90)
    assert.equal(ctx?.height, 30)
    assert.equal(ctx?.themeTone, 'light')
    const first = fake.calls.publishFrame[0]!
    assert.equal(first.seq, 1)
    assert.equal(first.title, record.descriptor.label)
    assert.equal(first.themeTone, 'light')
    assert.deepEqual(first.frame, { kind: 'text', spans: [{ text: 'initial', tone: 'primary' }] })
    assert.equal('extra' in (first.frame as unknown as Record<string, unknown>), false)
    ;(rawInitial.spans[0] as { text: string }).text = 'mutated after create'
    assert.equal((first.frame as Extract<ExtensionView, { kind: 'text' }>).spans[0]?.text, 'initial')
    assert.equal(errors.length, 0)
    assert.equal(clears.length, 1)

    theme = 'dark'
    themeListener?.()
    await vi.advanceTimersByTimeAsync(15)
    assert.equal(fake.calls.publishFrame.length, 1, 'the 16ms batch has not elapsed')
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(fake.calls.publishFrame.length, 2)
    assert.equal(fake.calls.publishFrame[1]?.seq, 2)
    assert.equal(fake.calls.publishFrame[1]?.themeTone, 'dark')
    assert.equal(themeListener !== undefined, true)

    ctx!.update(textView('update-1'))
    ctx!.update(textView('update-2'))
    ctx!.setTitle('Live title')
    await vi.advanceTimersByTimeAsync(15)
    assert.equal(fake.calls.publishFrame.length, 2)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(fake.calls.publishFrame.length, 3)
    const third = fake.calls.publishFrame[2]!
    assert.equal(third.seq, 3)
    assert.equal(third.title, 'Live title')
    assert.equal(third.themeTone, 'dark')
    assert.deepEqual(third.frame, { kind: 'text', spans: [{ text: 'update-2' }] })
    assert.equal(errors.length, 0)

    host.dispose()
    await flushUntil(() => fake.calls.closeChannel.length === 1)
    assert.equal(fake.calls.closeChannel[0]?.reason, 'closed-by-plugin')
    assert.equal(disposed, 1)
    assert.equal(themeListener, undefined)
    assert.equal(closedPanes.length, 0)
    assert.deepEqual(evicted, ['plugin-panel:ext:acme/panel:default'])
  } finally {
    vi.useRealTimers()
  }
})

test('synchronous self-close inside create skips the first frame and jump-starts close-before-abort cleanup', async () => {
  const events: string[] = []
  const diag = createDiagRecorder()
  const closeGate = deferred<{ readonly ok: true; readonly value: { readonly ok: true } }>()
  const fake = createFakePanelCapability({
    events,
    closeChannel: async () => {
      events.push('closeChannel:start')
      return await closeGate.promise
    },
  })
  const evicted: string[] = []
  const router = createPaneRouter({ evicted })
  const { host, errors, clears } = createOverlayHarness({
    router,
    companionPanel: { capability: fake.capability, diag: diag.diag },
  })
  const registry = new CompanionPanelRegistry()
  let disposed = 0
  const record = registerRecord(registry, (ctx) => {
    ctx.close()
    ctx.update(textView('during create'))
    ctx.setTitle('during create')
    return {
      initialView: textView('skipped initial view'),
      dispose: () => { events.push('instance.dispose'); disposed += 1 },
    }
  })
  assert.deepEqual(await host.openPanel(requestFor(record)), {
    kind: 'opened-pane',
    host: 'fake',
    paneId: 'pane-1',
  })
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.closeChannel.length === 1)
  assert.equal(fake.calls.publishFrame.length, 0)
  assert.equal(disposed, 1)
  assert.equal(errors.length, 0)
  assert.equal(clears.length, 0)
  assert.deepEqual(events, ['instance.dispose', 'closeChannel:start'])
  assert.equal(fake.calls.watchEvents[0]?.signal?.aborted, false)
  closeGate.resolve({ ok: true, value: { ok: true } })
  await flushUntil(() => fake.streams[0]!.isDisposed())
  assert.deepEqual(events, ['instance.dispose', 'closeChannel:start', 'watch.abort', 'watch.dispose'])
  assert.deepEqual(evicted, ['plugin-panel:ext:acme/panel:default'])
  host.dispose()
})

test('ctx update and setTitle after create are sanitized and live; invalid initialView and getter self-close settle create-failed or closed-by-plugin', async () => {
  const diag = createDiagRecorder()
  const fake = createFakePanelCapability()
  const evicted: string[] = []
  const router = createPaneRouter({ evicted })
  const { host, errors, clears } = createOverlayHarness({
    router,
    companionPanel: { capability: fake.capability, diag: diag.diag },
    frameBatchMs: 1,
  })
  const registry = new CompanionPanelRegistry()
  let ctx: AdvancedCompanionPanelContext | undefined
  const record = registerRecord(registry, (createdCtx) => {
    ctx = createdCtx
    return {
      initialView: textView('initial'),
      onResize: noop,
      onInput: noop,
      dispose: noop,
    }
  }, { id: 'live-updates' })
  await host.openPanel(requestFor(record))
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.publishFrame.length === 1)
  ctx!.update({ kind: 'text', spans: [{ text: 'live', tone: 'success' }] })
  await vi.waitFor(() => assert.equal(fake.calls.publishFrame.length, 2))
  const liveFrame = fake.calls.publishFrame[1]!.frame
  assert.deepEqual(liveFrame, { kind: 'text', spans: [{ text: 'live', tone: 'success' }] })
  ctx!.update({ kind: 'bogus' } as never)
  await Promise.resolve()
  assert.equal(fake.calls.publishFrame.length, 2)
  assert.equal(errors.length, 1)
  ctx!.update(textView('recovered'))
  await vi.waitFor(() => assert.equal(fake.calls.publishFrame.length, 3))
  assert.equal(clears.length, 3)
  host.dispose()

  const badDiag = createDiagRecorder()
  const badFake = createFakePanelCapability()
  const badHarness = createOverlayHarness({
    router: createPaneRouter(),
    companionPanel: { capability: badFake.capability, diag: badDiag.diag },
  })
  const badRegistry = new CompanionPanelRegistry()
  let badDisposed = 0
  const badRecord = registerRecord(badRegistry, () => ({
    initialView: { kind: 'bogus' } as never,
    dispose: () => { badDisposed += 1 },
  }), { id: 'bad-initial' })
  await badHarness.host.openPanel(requestFor(badRecord))
  badFake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => badFake.calls.closeChannel.length === 1)
  assert.equal(badFake.calls.closeChannel[0]?.reason, 'create-failed')
  assert.equal(badFake.calls.publishFrame.length, 0)
  assert.equal(badDisposed, 1)
  assert.equal(badHarness.errors.length, 1)
  badHarness.host.dispose()

  const getterDiag = createDiagRecorder()
  const getterFake = createFakePanelCapability()
  const getterHarness = createOverlayHarness({
    router: createPaneRouter(),
    companionPanel: { capability: getterFake.capability, diag: getterDiag.diag },
  })
  const getterRegistry = new CompanionPanelRegistry()
  let getterDisposed = 0
  let getterCtx: AdvancedCompanionPanelContext | undefined
  const getterRecord = registerRecord(getterRegistry, (createdCtx) => {
    getterCtx = createdCtx
    return {
      get initialView(): ExtensionView {
        getterCtx!.close()
        return textView('ignored initial view')
      },
      dispose: () => { getterDisposed += 1 },
    }
  }, { id: 'getter-self-close' })
  await getterHarness.host.openPanel(requestFor(getterRecord))
  getterFake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => getterFake.calls.closeChannel.length === 1)
  assert.equal(getterFake.calls.closeChannel[0]?.reason, 'closed-by-plugin')
  assert.equal(getterFake.calls.publishFrame.length, 0)
  assert.equal(getterDisposed, 1)
  assert.equal(getterHarness.errors.length, 0)
  getterHarness.host.dispose()
})

test('resize input invokes onResize exclusively when present and falls back to onInput without rewriting readonly ctx geometry', async () => {
  const fake = createFakePanelCapability()
  const { host } = createOverlayHarness({
    router: createPaneRouter(),
    companionPanel: { capability: fake.capability, diag: createDiagRecorder().diag },
  })
  const registry = new CompanionPanelRegistry()
  const resizeCalls: Array<[number, number]> = []
  const inputCalls: Array<{ readonly kind: string; readonly width?: number; readonly height?: number }> = []
  let ctxA: AdvancedCompanionPanelContext | undefined
  const recordA = registerRecord(registry, (ctx) => {
    ctxA = ctx
    return {
      initialView: textView('with onResize'),
      onResize: (width, height) => { resizeCalls.push([width, height]) },
      onInput: (event) => { inputCalls.push(event as never) },
    }
  }, { id: 'resize-a' })
  const recordB = registerRecord(registry, () => ({
    initialView: textView('without onResize'),
    onInput: (event) => { inputCalls.push(event as never) },
  }), { id: 'resize-b' })
  await host.openPanel(requestFor(recordA))
  await host.openPanel(requestFor(recordB))
  assert.equal(fake.streams.length, 2)
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  fake.streams[1]!.push({ kind: 'attached', width: 70, height: 20 })
  await flushUntil(() => fake.calls.publishFrame.length === 2)

  fake.streams[0]!.push({ kind: 'input', event: { kind: 'resize', width: 101, height: 41 } })
  fake.streams[1]!.push({ kind: 'input', event: { kind: 'resize', width: 102, height: 42 } })
  await flushUntil(() => resizeCalls.length === 1 && inputCalls.length === 1)
  assert.deepEqual(resizeCalls, [[101, 41]])
  assert.deepEqual(inputCalls, [{ kind: 'resize', width: 102, height: 42 }])
  assert.equal(ctxA?.width, 80)
  assert.equal(ctxA?.height, 22)
  host.dispose()
})

test('publishFrame fulfilled rejection records diagnostics and tears down the active channel', async () => {
  const diag = createDiagRecorder()
  const published = deferred<{ readonly ok: true; readonly value: { readonly ok: false; readonly code: 'channel-not-found' } }>()
  const fake = createFakePanelCapability({
    publishFrame: async () => await published.promise,
  })
  const evicted: string[] = []
  const closedPanes: string[] = []
  const { host } = createOverlayHarness({
    router: createPaneRouter({ evicted, closedPanes }),
    companionPanel: { capability: fake.capability, diag: diag.diag },
  })
  const registry = new CompanionPanelRegistry()
  let disposed = 0
  const record = registerRecord(registry, () => ({
    initialView: textView('pending publish'),
    dispose: () => { disposed += 1 },
  }))
  await host.openPanel(requestFor(record))
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.publishFrame.length === 1)
  published.resolve({ ok: true, value: { ok: false, code: 'channel-not-found' } })
  await flushUntil(() => fake.calls.closeChannel.length === 1)
  assert.equal(fake.calls.closeChannel[0]?.reason, 'closed-by-plugin')
  assert.equal(disposed, 1)
  assert.ok(diag.warnings.some(entry => entry.message.includes('publishFrame failed')))
  await flushUntil(() => fake.streams[0]!.isDisposed())
  assert.deepEqual(evicted, ['plugin-panel:ext:acme/panel:default'])
  assert.equal(closedPanes.length, 0)
  host.dispose()
})

test('an active channel close settles before watchEvents is aborted, and a failed closeChannel falls back to closePane', async () => {
  const events: string[] = []
  const closeGate = deferred<{ readonly ok: true; readonly value: { readonly ok: true } }>()
  const diag = createDiagRecorder()
  const fake = createFakePanelCapability({
    events,
    closeChannel: async () => {
      events.push('closeChannel:start')
      return await closeGate.promise
    },
  })
  const evicted: string[] = []
  const closedPanes: string[] = []
  const { host } = createOverlayHarness({
    router: createPaneRouter({ evicted, closedPanes }),
    companionPanel: { capability: fake.capability, diag: diag.diag },
  })
  const registry = new CompanionPanelRegistry()
  let ctx: AdvancedCompanionPanelContext | undefined
  const record = registerRecord(registry, (createdCtx) => {
    ctx = createdCtx
    return { initialView: textView('close order'), dispose: noop }
  })
  await host.openPanel(requestFor(record))
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.publishFrame.length === 1)
  ctx!.close()
  await flushUntil(() => fake.calls.closeChannel.length === 1)
  assert.deepEqual(events, ['closeChannel:start'])
  assert.equal(fake.calls.watchEvents[0]?.signal?.aborted, false)
  closeGate.resolve({ ok: true, value: { ok: true } })
  await flushUntil(() => fake.streams[0]!.isDisposed())
  assert.deepEqual(events, ['closeChannel:start', 'watch.abort', 'watch.dispose'])
  assert.deepEqual(evicted, ['plugin-panel:ext:acme/panel:default'])
  assert.equal(closedPanes.length, 0)
  host.dispose()

  const failDiag = createDiagRecorder()
  const failFake = createFakePanelCapability({
    closeChannel: async () => ({ ok: false, error: new Error('close RPC failed') }),
  })
  const failEvicted: string[] = []
  const failClosedPanes: string[] = []
  const failHarness = createOverlayHarness({
    router: createPaneRouter({ evicted: failEvicted, closedPanes: failClosedPanes }),
    companionPanel: { capability: failFake.capability, diag: failDiag.diag },
  })
  const failRegistry = new CompanionPanelRegistry()
  let failCtx: AdvancedCompanionPanelContext | undefined
  const failRecord = registerRecord(failRegistry, (createdCtx) => {
    failCtx = createdCtx
    return { initialView: textView('close failure'), dispose: noop }
  })
  await failHarness.host.openPanel(requestFor(failRecord))
  failFake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => failFake.calls.publishFrame.length === 1)
  failCtx!.close()
  await flushUntil(() => failClosedPanes.length === 1)
  assert.deepEqual(failClosedPanes, ['plugin-panel:ext:acme/panel:default'])
  assert.equal(failEvicted.length, 0)
  assert.ok(failDiag.warnings.some(entry => entry.message.includes('closeChannel failed')))
  failHarness.host.dispose()
})

test('prepareSplit refusal and rollback unlock the pane controller, and opening fullscreen closes an active channel', async () => {
  for (const code of ['gateway/invocation-unavailable', 'gateway/service-unavailable', 'gateway/method-unavailable'] as const) {
    const diag = createDiagRecorder()
    const fake = createFakePanelCapability({
      openChannel: async () => ({
        ok: false,
        error: Object.assign(new Error(code), { code }),
      }),
    })
    const { host, overlays, errors } = createOverlayHarness({
      router: createPaneRouter(),
      companionPanel: { capability: fake.capability, diag: diag.diag },
    })
    const registry = new CompanionPanelRegistry()
    let createCalls = 0
    const record = registerRecord(registry, () => {
      createCalls += 1
      return { initialView: textView('fallback') }
    })
    assert.deepEqual(await host.openPanel(requestFor(record)), {
      kind: 'opened-fullscreen',
      reason: 'split-failed',
    })
    assert.equal(overlays.length, 1)
    assert.equal(createCalls, 1, 'the fallback runs the fullscreen create exactly once')
    assert.equal(errors.length, 0)
    assert.equal(fake.calls.publishFrame.length, 0)
    assert.ok(diag.warnings.some(entry => entry.message.includes('openChannel')))
    host.dispose()
  }

  const rollbackDiag = createDiagRecorder()
  const rollbackFake = createFakePanelCapability()
  const rollbackEvicted: string[] = []
  const rollbackHarness = createOverlayHarness({
    router: createPaneRouter({ rollbackPrepared: true, evicted: rollbackEvicted }),
    companionPanel: { capability: rollbackFake.capability, diag: rollbackDiag.diag },
  })
  const rollbackRegistry = new CompanionPanelRegistry()
  let rollbackCreateCalls = 0
  const rollbackRecord = registerRecord(rollbackRegistry, () => {
    rollbackCreateCalls += 1
    return { initialView: textView('never created') }
  })
  assert.deepEqual(await rollbackHarness.host.openPanel(requestFor(rollbackRecord)), {
    kind: 'opened-fullscreen',
    reason: 'split-failed',
  })
  assert.equal(rollbackCreateCalls, 0)
  assert.equal(rollbackFake.calls.closeChannel.length, 1)
  assert.equal(rollbackFake.calls.closeChannel[0]?.reason, 'split-rollback')
  assert.equal(rollbackFake.calls.publishFrame.length, 0)
  rollbackHarness.host.dispose()

  const diag = createDiagRecorder()
  const fake = createFakePanelCapability()
  const router = createPaneRouter()
  const { host, overlays } = createOverlayHarness({
    router,
    companionPanel: { capability: fake.capability, diag: diag.diag },
  })
  const registry = new CompanionPanelRegistry()
  let createCount = 0
  const record = registerRecord(registry, (ctx) => {
    createCount += 1
    const number = createCount
    return { initialView: textView(`create ${number}: mode ${ctx.mode}`), dispose: noop }
  })
  await host.openPanel(requestFor(record))
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.publishFrame.length === 1)
  const force = await host.openPanel({ ...requestFor(record), options: { forceFullscreen: true } })
  assert.deepEqual(force, { kind: 'opened-fullscreen', reason: 'forced' })
  assert.equal(fake.calls.closeChannel.length, 1)
  assert.equal(fake.calls.closeChannel[0]?.reason, 'closed-by-plugin')
  assert.equal(overlays.length, 1)
  assert.equal(overlays[0]?.updates.length, 1)
  host.dispose()
})

test('the 10s client attach TTL and bounded open/close timeouts settle with cleanup', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const diag = createDiagRecorder()
    const fake = createFakePanelCapability()
    const evicted: string[] = []
    const { host } = createOverlayHarness({
      router: createPaneRouter({ evicted }),
      companionPanel: { capability: fake.capability, diag: diag.diag },
      clientAttachTtlMs: 10_000,
    })
    const registry = new CompanionPanelRegistry()
    let createCalls = 0
    const record = registerRecord(registry, () => {
      createCalls += 1
      return { initialView: textView('never attaches') }
    })
    assert.equal((await host.openPanel(requestFor(record))).kind, 'opened-pane')
    await vi.advanceTimersByTimeAsync(9_999)
    assert.equal(fake.calls.closeChannel.length, 0)
    await vi.advanceTimersByTimeAsync(1)
    await flushUntil(() => fake.calls.closeChannel.length === 1)
    assert.equal(fake.calls.closeChannel[0]?.reason, 'attach-timeout')
    assert.equal(createCalls, 0)
    assert.deepEqual(evicted, ['plugin-panel:ext:acme/panel:default'])
    host.dispose()
    vi.useRealTimers()

    const openTimeoutFake = createFakePanelCapability({
      openChannel: async (_spec, signal) => await new Promise(resolve => {
        const current = signal ?? new AbortController().signal
        current.addEventListener('abort', () => {
          resolve({ ok: false, error: new Error('open timeout') })
        }, { once: true })
      }),
    })
    const openTimeout = createOverlayHarness({
      router: createPaneRouter(),
      companionPanel: { capability: openTimeoutFake.capability, diag: createDiagRecorder().diag },
      openTimeoutMs: 20,
    })
    const openRegistry = new CompanionPanelRegistry()
    const openRecord = registerRecord(openRegistry, () => ({ initialView: textView('unused') }))
    const opening = openTimeout.host.openPanel(requestFor(openRecord))
    assert.deepEqual(await opening, { kind: 'opened-fullscreen', reason: 'split-failed' })
    assert.equal(openTimeout.overlays.length, 1)
    openTimeout.host.dispose()

    const closeTimeoutFake = createFakePanelCapability({
      closeChannel: async (_channelId, _reason, signal) => await new Promise(resolve => {
        const current = signal ?? new AbortController().signal
        current.addEventListener('abort', () => {
          resolve({ ok: false, error: new Error('close timeout') })
        }, { once: true })
      }),
    })
    const closedPanes: string[] = []
    const closeTimeout = createOverlayHarness({
      router: createPaneRouter({ closedPanes }),
      companionPanel: { capability: closeTimeoutFake.capability, diag: createDiagRecorder().diag },
      closeTimeoutMs: 20,
    })
    const closeRegistry = new CompanionPanelRegistry()
    let closeCtx: AdvancedCompanionPanelContext | undefined
    const closeRecord = registerRecord(closeRegistry, (ctx) => {
      closeCtx = ctx
      return { initialView: textView('close timeout') }
    })
    await closeTimeout.host.openPanel(requestFor(closeRecord))
    closeTimeoutFake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
    await flushUntil(() => closeTimeoutFake.calls.publishFrame.length === 1)
    closeCtx!.close()
    await flushUntil(() => closeTimeoutFake.calls.closeChannel.length === 1)
    await vi.waitFor(() => { assert.equal(closedPanes.length, 1) })
    assert.deepEqual(closedPanes, ['plugin-panel:ext:acme/panel:default'])
    closeTimeout.host.dispose()
  } finally {
    vi.useRealTimers()
  }
})

test('closePanel matches only its registration generation and dispose closes every active channel', async () => {
  const diag = createDiagRecorder()
  const fake = createFakePanelCapability()
  const { host } = createOverlayHarness({
    router: createPaneRouter(),
    companionPanel: { capability: fake.capability, diag: diag.diag },
  })
  const registry = new CompanionPanelRegistry()
  const oldRecord = registerRecord(registry, () => ({ initialView: textView('old') }), { id: 'generation' })
  await host.openPanel(requestFor(oldRecord))
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.publishFrame.length === 1)
  registry.unregister(oldRecord.descriptor.panelId, oldRecord.registrationGeneration)
  const newRecord = registerRecord(registry, () => ({ initialView: textView('new') }), { id: 'generation' })
  await host.openPanel(requestFor(newRecord))
  fake.streams[1]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.publishFrame.length === 2)
  assert.equal(fake.calls.closeChannel.length, 1, 'replacing the pane closes the old channel')
  assert.equal(fake.calls.closeChannel[0]?.reason, 'closed-by-plugin')
  host.closePanel(oldRecord.descriptor.panelId, oldRecord.registrationGeneration, 'plugin-unloaded')
  await Promise.resolve()
  assert.equal(fake.calls.closeChannel.length, 1, 'a stale generation cannot close the newer panel')
  host.closePanel(newRecord.descriptor.panelId, newRecord.registrationGeneration, 'plugin-unloaded')
  await flushUntil(() => fake.calls.closeChannel.length === 2)
  assert.equal(fake.calls.closeChannel[1]?.reason, 'plugin-unloaded')
  host.dispose()
})


test('closePanel or dispose synchronously inside companion create still disposes the returned instance once', async () => {
  for (const action of ['closePanel', 'dispose'] as const) {
    const id = `sync-close-${action.toLowerCase()}`
    const diag = createDiagRecorder()
    const fake = createFakePanelCapability()
    const evicted: string[] = []
    const { host } = createOverlayHarness({
      router: createPaneRouter({ evicted }),
      companionPanel: { capability: fake.capability, diag: diag.diag },
    })
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    let ctxRef: AdvancedCompanionPanelContext | undefined
    let record!: RegisteredCompanionPanelRecord
    record = registerRecord(registry, (ctx) => {
      ctxRef = ctx
      if (action === 'closePanel') {
        // The same seam and reason the public registration handle.dispose() uses.
        host.closePanel(record.descriptor.panelId, record.registrationGeneration, 'disposed')
      } else {
        host.dispose()
      }
      return {
        initialView: textView('instance returned after synchronous close'),
        dispose: () => { disposed += 1 },
      }
    }, { id })
    assert.deepEqual(await host.openPanel(requestFor(record)), {
      kind: 'opened-pane',
      host: 'fake',
      paneId: 'pane-1',
    })
    fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
    await flushUntil(() => disposed === 1 && evicted.length === 1)
    assert.equal(disposed, 1, `${action}: the returned instance is disposed exactly once`)
    assert.equal(fake.calls.publishFrame.length, 0, `${action}: initial frame is skipped`)
    assert.equal(fake.calls.closeChannel.length, 1)
    assert.equal(fake.calls.closeChannel[0]?.reason, 'closed-by-plugin')
    assert.deepEqual(evicted, [`plugin-panel:ext:acme/${id}:default`])

    ctxRef!.update(textView('after close'))
    ctxRef!.setTitle('After close')
    ctxRef!.close()
    await Promise.resolve()
    assert.equal(fake.calls.publishFrame.length, 0)
    assert.equal(disposed, 1)
    assert.equal(fake.calls.closeChannel.length, 1)
    if (action === 'closePanel') host.dispose()
  }
})

test('pane-to-fullscreen replacement defers old pane dispose until the new fullscreen is committed, so a newer nested panel stays on top', async () => {
  const diag = createDiagRecorder()
  const fake = createFakePanelCapability()
  const events: string[] = []
  const router: CompanionOpenRouter = {
    canSplitRight: () => true,
    evict: () => { events.push('evict') },
    closePane: async () => { events.push('closePane') },
    open: async (spec, openOptions) => {
      if (openOptions?.forceFullscreen === true) {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'forced' }
      }
      const prepared = spec.prepareSplit === undefined
        ? undefined
        : await spec.prepareSplit(openOptions?.signal ?? new AbortController().signal)
      if (prepared === undefined) {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'split-failed' }
      }
      return { kind: 'opened-pane', host: 'fake', paneId: 'pane-1' }
    },
  }
  const { host, overlays } = createOverlayHarness({
    router,
    companionPanel: { capability: fake.capability, diag: diag.diag },
  })
  const registry = new CompanionPanelRegistry()
  let nestedOpen: Promise<unknown> | undefined
  const recordB = registerRecord(registry, () => {
    events.push('create-b')
    return {
      initialView: textView('panel b'),
      dispose: () => { events.push('dispose-b') },
    }
  }, { id: 'newer-b' })
  let createCount = 0
  let paneCtx: AdvancedCompanionPanelContext | undefined
  const recordA = registerRecord(registry, (ctx) => {
    createCount += 1
    const number = createCount
    if (number === 1) paneCtx = ctx
    events.push(`create-a-${number}`)
    return {
      initialView: textView(`panel a ${number}`),
      dispose: () => {
        events.push(`dispose-a-${number}`)
        if (number === 1) {
          nestedOpen = host.openPanel({
            ...requestFor(recordB),
            options: { forceFullscreen: true },
          })
        }
      },
    }
  }, { id: 'a' })

  assert.deepEqual(await host.openPanel(requestFor(recordA)), {
    kind: 'opened-pane',
    host: 'fake',
    paneId: 'pane-1',
  })
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.publishFrame.length === 1)
  assert.equal(paneCtx?.mode, 'companion-pane')

  assert.deepEqual(await host.openPanel({
    ...requestFor(recordA),
    options: { forceFullscreen: true },
  }), { kind: 'opened-fullscreen', reason: 'forced' })
  await flushUntil(() => nestedOpen !== undefined && overlays.length === 2)
  await nestedOpen
  assert.deepEqual(overlays.map(overlay => overlay.spec.title), ['Panel a', 'Panel newer-b'])
  assert.equal(overlays[0]?.lease.closed, false)
  assert.equal(overlays[1]?.lease.closed, false)
  assert.ok(events.indexOf('create-a-2') >= 0)
  assert.ok(events.indexOf('create-a-2') < events.indexOf('dispose-a-1'),
    'the old pane instance is disposed only after the replacement fullscreen commits')
  assert.ok(events.indexOf('dispose-a-1') < events.indexOf('create-b'),
    'the newer nested panel opened by the old dispose callback is mounted after the replacement')
  host.dispose()
})

test('fullscreen-to-pane replacement defers old fullscreen dispose until the split result commits', async () => {
  const diag = createDiagRecorder()
  const fake = createFakePanelCapability()
  const events: string[] = []
  let mode: 'fullscreen' | 'pane' = 'fullscreen'
  const router: CompanionOpenRouter = {
    canSplitRight: () => true,
    evict: () => { events.push('evict') },
    closePane: async () => { events.push('closePane') },
    open: async (spec, openOptions) => {
      if (openOptions?.forceFullscreen === true || mode === 'fullscreen') {
        await spec.openFullscreen()
        return {
          kind: 'opened-fullscreen',
          reason: openOptions?.forceFullscreen === true ? 'forced' : 'mode-fullscreen',
        }
      }
      const prepared = spec.prepareSplit === undefined
        ? undefined
        : await spec.prepareSplit(openOptions?.signal ?? new AbortController().signal)
      if (prepared === undefined) {
        await spec.openFullscreen()
        return { kind: 'opened-fullscreen', reason: 'split-failed' }
      }
      events.push('router:pane-commit')
      return { kind: 'opened-pane', host: 'fake', paneId: 'pane-1' }
    },
  }
  const { host, overlays } = createOverlayHarness({
    router,
    companionPanel: { capability: fake.capability, diag: diag.diag },
  })
  const registry = new CompanionPanelRegistry()
  let nestedOpen: Promise<unknown> | undefined
  const recordB = registerRecord(registry, () => {
    events.push('create-b')
    return {
      initialView: textView('panel b'),
      dispose: () => { events.push('dispose-b') },
    }
  }, { id: 'newer-b' })
  let createCount = 0
  const recordA = registerRecord(registry, (ctx) => {
    createCount += 1
    const number = createCount
    events.push(`create-a-${number}`)
    return {
      initialView: textView(`panel a ${number} ${ctx.mode}`),
      dispose: () => {
        events.push(`dispose-a-${number}`)
        if (number === 1) {
          nestedOpen = host.openPanel({
            ...requestFor(recordB),
            options: { forceFullscreen: true },
          })
        }
      },
    }
  }, { id: 'a' })

  assert.deepEqual(await host.openPanel(requestFor(recordA)), {
    kind: 'opened-fullscreen',
    reason: 'mode-fullscreen',
  })
  assert.equal(overlays.length, 1)
  mode = 'pane'
  assert.deepEqual(await host.openPanel(requestFor(recordA)), {
    kind: 'opened-pane',
    host: 'fake',
    paneId: 'pane-1',
  })
  await flushUntil(() => nestedOpen !== undefined && overlays.length === 2)
  await nestedOpen
  assert.equal(overlays[0]?.lease.closed, true, 'the replaced fullscreen lease closed')
  assert.deepEqual(overlays.map(overlay => overlay.spec.title), ['Panel a', 'Panel newer-b'])
  assert.equal(overlays[1]?.lease.closed, false)
  assert.ok(events.indexOf('router:pane-commit') < events.indexOf('dispose-a-1'),
    'the old fullscreen instance disposes only after the split commits')
  assert.ok(events.indexOf('dispose-a-1') < events.indexOf('create-b'),
    'a newer nested fullscreen opened by dispose mounts after the split commit')
  fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
  await flushUntil(() => fake.calls.publishFrame.length === 1)
  assert.ok(events.includes('create-a-2'))
  host.dispose()
})

test('reopening while an old channel close is pending waits for settlement instead of focusing the dying pane', async () => {
  for (const outcome of ['success', 'failure'] as const) {
    let doc = {
      theme: 'dark', iconStyle: 'symbols', footer: 'default', fullscreen: 'off',
      busyEnter: 'queue', localShellSandbox: 'bypass', homeEndKeys: 'input',
      displayPreset: 'regular', progressUpdates: 'milestones', gitAttribution: 'off',
      responseStyle: 'default', notificationMode: 'unfocused', notificationMethod: 'auto',
      terminalProgress: 'auto', wheelScrollLines: '1', companionOpenMode: 'split',
      companionHost: 'wezterm', companionMinColumns: '120', companionSplitPercent: '45',
      companionDisabledPanels: '',
    } as TuiSettingsDoc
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
    const splitRequests: Array<{ readonly anchorPaneId: string }> = []
    const handles: Array<{ readonly host: 'wezterm'; readonly paneId: string }> = []
    const focused: Array<{ readonly paneId: string }> = []
    const closed: Array<{ readonly paneId: string }> = []
    let nextHandle = 1
    const adapter: PaneHostAdapter = {
      id: 'wezterm',
      tier: 'terminal',
      matchesEnvironment: () => true,
      probe: async () => probeResult,
      split: async (request) => {
        splitRequests.push({ anchorPaneId: request.anchorPaneId })
        const handle = { host: 'wezterm' as const, paneId: `pane-${nextHandle++}` }
        handles.push(handle)
        return handle
      },
      isAlive: async () => true,
      focus: async (handle) => { focused.push({ paneId: handle.paneId }) },
      close: async (handle) => { closed.push({ paneId: handle.paneId }) },
    }
    const controllerDiag: Diag = {
      debug: noop, info: noop, warn: noop, error: noop, dispose: noop,
    }
    const controller = createCompanionPaneController({
      adapters: [adapter],
      env: {},
      columns: () => 140,
      tuiSettings: { get: () => doc, replace: (next) => { doc = next } },
      buildArgv: () => ['companion', '--run'],
      diag: controllerDiag,
    })
    await controller.warmProbe('wezterm')

    const closeGate = deferred<Awaited<ReturnType<RemoteCompanionPanelCapability['closeChannel']>>>()
    let closeCalls = 0
    const fake = createFakePanelCapability({
      closeChannel: async () => {
        closeCalls += 1
        if (closeCalls === 1) return await closeGate.promise
        return { ok: true, value: { ok: true } }
      },
    })
    const diag = createDiagRecorder()
    const { host } = createOverlayHarness({
      router: controller,
      companionPanel: { capability: fake.capability, diag: diag.diag },
    })
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    let firstCtx: AdvancedCompanionPanelContext | undefined
    const record = registerRecord(registry, (ctx) => {
      if (firstCtx === undefined) firstCtx = ctx
      return {
        initialView: textView(`reopen ${outcome}`),
        dispose: () => { disposed += 1 },
      }
    }, { id: `reopen-${outcome}` })
    assert.deepEqual(await host.openPanel(requestFor(record)), {
      kind: 'opened-pane',
      host: 'wezterm',
      paneId: 'pane-1',
    })
    fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
    await flushUntil(() => fake.calls.publishFrame.length === 1)

    firstCtx!.close()
    await flushUntil(() => fake.calls.closeChannel.length === 1)
    assert.equal(fake.calls.closeChannel[0]?.reason, 'closed-by-plugin')
    const reopening = host.openPanel(requestFor(record))
    let reopeningSettled = false
    reopening.then(() => { reopeningSettled = true })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(reopeningSettled, false, `${outcome}: reopen does not focus a closing pane`)
    assert.deepEqual(focused, [], `${outcome}: the dying pane is never focused`)
    assert.equal(splitRequests.length, 1)

    if (outcome === 'success') {
      closeGate.resolve({ ok: true, value: { ok: true } })
    } else {
      closeGate.resolve({ ok: false, error: new Error('close RPC failed') })
    }
    assert.deepEqual(await reopening, {
      kind: 'opened-pane',
      host: 'wezterm',
      paneId: 'pane-2',
    })
    assert.deepEqual(focused, [])
    assert.equal(splitRequests.length, 2)
    assert.equal(disposed, 1)
    if (outcome === 'success') {
      assert.deepEqual(closed, [], 'a successful channel close evicts the old tracked pane without closing its OS pane')
    } else {
      assert.deepEqual(closed, [{ paneId: 'pane-1' }], 'a failed close closes the old OS pane before the replacement split')
    }
    assert.equal(handles[0]?.paneId, 'pane-1')
    assert.equal(handles[1]?.paneId, 'pane-2')
    fake.streams[1]!.push({ kind: 'attached', width: 80, height: 22 })
    await flushUntil(() => fake.calls.publishFrame.length === 2)
    host.dispose()
    await flushUntil(() => fake.calls.closeChannel.length === 2)
    controller.dispose()
  }
})


function createGatedPaneController() {
  let doc = {
    theme: 'dark', iconStyle: 'symbols', footer: 'default', fullscreen: 'off',
    busyEnter: 'queue', localShellSandbox: 'bypass', homeEndKeys: 'input',
    displayPreset: 'regular', progressUpdates: 'milestones', gitAttribution: 'off',
    responseStyle: 'default', notificationMode: 'unfocused', notificationMethod: 'auto',
    terminalProgress: 'auto', wheelScrollLines: '1', companionOpenMode: 'split',
    companionHost: 'wezterm', companionMinColumns: '120', companionSplitPercent: '45',
    companionDisabledPanels: '',
  } as TuiSettingsDoc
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
  const splitRequests: Array<{ readonly anchorPaneId: string }> = []
  const handles: Array<{ readonly host: 'wezterm'; readonly paneId: string }> = []
  const focused: Array<{ readonly paneId: string }> = []
  const closed: Array<{ readonly paneId: string }> = []
  const isAliveCalls: Array<{ readonly paneId: string }> = []
  const aliveGate = deferred<boolean>()
  let aliveGateUsed = false
  let nextHandle = 1
  const adapter: PaneHostAdapter = {
    id: 'wezterm',
    tier: 'terminal',
    matchesEnvironment: () => true,
    probe: async () => probeResult,
    split: async (request) => {
      splitRequests.push({ anchorPaneId: request.anchorPaneId })
      const handle = { host: 'wezterm' as const, paneId: `pane-${nextHandle++}` }
      handles.push(handle)
      return handle
    },
    isAlive: async (handle) => {
      isAliveCalls.push({ paneId: handle.paneId })
      if (!aliveGateUsed) {
        aliveGateUsed = true
        return await aliveGate.promise
      }
      return true
    },
    focus: async (handle) => { focused.push({ paneId: handle.paneId }) },
    close: async (handle) => { closed.push({ paneId: handle.paneId }) },
  }
  const diag: Diag = {
    debug: noop, info: noop, warn: noop, error: noop, dispose: noop,
  }
  const controller = createCompanionPaneController({
    adapters: [adapter],
    env: {},
    columns: () => 140,
    tuiSettings: { get: () => doc, replace: (next) => { doc = next } },
    buildArgv: () => ['companion', '--run'],
    diag,
  })
  return { controller, splitRequests, handles, focused, closed, isAliveCalls, aliveGate }
}

test('a reopen started before close never focuses the retired pane and splits only after the old close settles', async () => {
  for (const outcome of ['success', 'failure'] as const) {
    const pane = createGatedPaneController()
    await pane.controller.warmProbe('wezterm')
    const closeGate = deferred<Awaited<ReturnType<RemoteCompanionPanelCapability['closeChannel']>>>()
    let closeCalls = 0
    const fake = createFakePanelCapability({
      closeChannel: async () => {
        closeCalls += 1
        if (closeCalls === 1) return await closeGate.promise
        return { ok: true, value: { ok: true } }
      },
    })
    const diag = createDiagRecorder()
    const { host } = createOverlayHarness({
      router: pane.controller,
      companionPanel: { capability: fake.capability, diag: diag.diag },
    })
    const registry = new CompanionPanelRegistry()
    let disposed = 0
    let firstCtx: AdvancedCompanionPanelContext | undefined
    const record = registerRecord(registry, (ctx) => {
      if (firstCtx === undefined) firstCtx = ctx
      return {
        initialView: textView(`reopen-first ${outcome}`),
        dispose: () => { disposed += 1 },
      }
    }, { id: `reopen-first-${outcome}` })
    assert.deepEqual(await host.openPanel(requestFor(record)), {
      kind: 'opened-pane',
      host: 'wezterm',
      paneId: 'pane-1',
    })
    fake.streams[0]!.push({ kind: 'attached', width: 80, height: 22 })
    await flushUntil(() => fake.calls.publishFrame.length === 1)

    const reopening = host.openPanel(requestFor(record))
    let reopeningSettled = false
    reopening.then(() => { reopeningSettled = true })
    await flushUntil(() => pane.isAliveCalls.length === 1)
    assert.deepEqual(pane.isAliveCalls, [{ paneId: 'pane-1' }])
    assert.equal(reopeningSettled, false)

    firstCtx!.close()
    await flushUntil(() => fake.calls.closeChannel.length === 1)
    assert.equal(fake.calls.closeChannel[0]?.reason, 'closed-by-plugin')
    pane.aliveGate.resolve(true)
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
    assert.deepEqual(pane.focused, [], `${outcome}: old pane is not focused after it is retired at close start`)
    assert.equal(pane.splitRequests.length, 1, `${outcome}: no new split while the old close is pending`)
    assert.equal(reopeningSettled, false)

    if (outcome === 'success') {
      closeGate.resolve({ ok: true, value: { ok: true } })
    } else {
      closeGate.resolve({ ok: false, error: new Error('old close failed') })
    }
    assert.deepEqual(await reopening, {
      kind: 'opened-pane',
      host: 'wezterm',
      paneId: 'pane-2',
    })
    assert.deepEqual(pane.splitRequests.map(request => request.anchorPaneId), ['anchor', 'anchor'])
    assert.deepEqual(pane.handles.map(handle => handle.paneId), ['pane-1', 'pane-2'])
    assert.equal(disposed, 1)
    assert.deepEqual(pane.focused, [], `${outcome}: neither the dying pane nor the replacement is spuriously focused`)
    if (outcome === 'success') {
      assert.deepEqual(pane.closed, [], 'a successful old close retires tracking only; the companion exits itself')
    } else {
      assert.deepEqual(pane.closed, [{ paneId: 'pane-1' }], 'a failed old close closes only the retired old OS pane')
    }
    fake.streams[1]!.push({ kind: 'attached', width: 80, height: 22 })
    await flushUntil(() => fake.calls.publishFrame.length === 2)
    assert.equal(fake.streams[1]!.isDisposed(), false)
    host.dispose()
    await flushUntil(() => fake.calls.closeChannel.length === 2)
    assert.deepEqual(pane.closed, outcome === 'success' ? [] : [{ paneId: 'pane-1' }],
      'tearing down the newer channel never closes the wrong pane')
    pane.controller.dispose()
  }
})
