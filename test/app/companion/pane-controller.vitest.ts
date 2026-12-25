import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createCompanionPaneController,
  type CompanionPaneController,
} from '../../../src/app/companion/pane-controller.ts'
import type {
  CompanionSlotClass,
  CompanionTargetSpec,
} from '../../../src/app/companion/open-router.ts'
import { createGatedCompanionRouter } from '../../../src/app/companion/open-router.ts'
import type {
  PaneHandle,
  PaneHostAdapter,
  PaneHostCapabilities,
  PaneHostId,
  PaneHostProbeResult,
  PaneHostTier,
  PaneSplitRequest,
} from '../../../src/client/companion-pane/types.ts'
import { PaneHostError } from '../../../src/client/companion-pane/types.ts'
import type { TuiSettingsConfig, TuiSettingsDoc } from '../../../src/runtime/config-port.ts'
import type { Diag, DiagLevel } from '../../../src/runtime/process/diagnostics.ts'
import { cancellationError, isCancellation } from '../../../src/runtime/process/tasks.ts'

const DEFAULT_CAPABILITIES: PaneHostCapabilities = {
  supportsSizePercent: true,
  supportsSplitFromAnchor: true,
  supportsInPlaceReplace: false,
  supportsNoFocus: true,
}

function probeFor(
  host: PaneHostId,
  tier: PaneHostTier,
  capabilities: Partial<PaneHostCapabilities> = {},
  anchorPaneId = 'anchor',
  auxId?: string,
): PaneHostProbeResult {
  return {
    host,
    tier,
    anchorPaneId,
    ...(auxId === undefined ? {} : { auxId }),
    capabilities: { ...DEFAULT_CAPABILITIES, ...capabilities },
  }
}

interface FakeHostOptions {
  readonly id: PaneHostId
  readonly tier: PaneHostTier
  readonly matches?: boolean
  readonly probeResult?: PaneHostProbeResult
  readonly probe?: (signal?: AbortSignal) => Promise<PaneHostProbeResult | undefined>
  readonly split?: (request: PaneSplitRequest, signal?: AbortSignal) => Promise<PaneHandle>
  readonly isAlive?: (handle: PaneHandle, signal?: AbortSignal) => Promise<boolean>
  readonly focus?: (handle: PaneHandle, signal?: AbortSignal) => Promise<void>
  readonly close?: (handle: PaneHandle, signal?: AbortSignal) => Promise<void>
}

function createFakeHost(options: FakeHostOptions) {
  const calls = {
    probe: [] as Array<AbortSignal | undefined>,
    split: [] as PaneSplitRequest[],
    isAlive: [] as PaneHandle[],
    focus: [] as PaneHandle[],
    close: [] as PaneHandle[],
  }
  let nextPane = 1
  const defaultProbe = options.probeResult ?? probeFor(options.id, options.tier)
  const adapter: PaneHostAdapter = {
    id: options.id,
    tier: options.tier,
    matchesEnvironment: () => options.matches ?? true,
    probe: async (signal) => {
      calls.probe.push(signal)
      return options.probe === undefined ? defaultProbe : await options.probe(signal)
    },
    split: async (request, signal) => {
      calls.split.push(request)
      if (options.split !== undefined) return await options.split(request, signal)
      return { host: options.id, paneId: `${options.id}-p${nextPane++}` }
    },
    isAlive: async (handle, signal) => {
      calls.isAlive.push(handle)
      return options.isAlive === undefined ? true : await options.isAlive(handle, signal)
    },
    focus: async (handle, signal) => {
      calls.focus.push(handle)
      if (options.focus !== undefined) await options.focus(handle, signal)
    },
    close: async (handle, signal) => {
      calls.close.push(handle)
      if (options.close !== undefined) await options.close(handle, signal)
    },
  }
  return { adapter, calls }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function flushUntil(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 32; index += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  assert.ok(predicate(), 'condition did not settle within bounded microtasks')
}

function docFor(overrides: Partial<TuiSettingsDoc> = {}): TuiSettingsDoc {
  return {
    theme: 'auto',
    iconStyle: 'emoji',
    footer: 'full',
    fullscreen: 'on',
    busyEnter: 'queue',
    localShellSandbox: 'bypass',
    homeEndKeys: 'input',
    displayPreset: 'compact',
    progressUpdates: 'milestones',
    gitAttribution: 'off',
    responseStyle: 'default',
    notificationMode: 'unfocused',
    notificationMethod: 'auto',
    terminalProgress: '9;4+7501',
    wheelScrollLines: '1',
    companionOpenMode: 'auto',
    companionHost: 'wezterm',
    companionMinColumns: '120',
    companionSplitPercent: '45',
    companionDisabledPanels: '',
    ...overrides,
  }
}

interface NotificationRecord {
  readonly message: string
  readonly level: 'info' | 'warning' | 'error'
}

interface DiagRecord {
  readonly level: DiagLevel
  readonly message: string
  readonly fields?: Record<string, unknown>
}

function createHarness(options: {
  readonly hosts: readonly ReturnType<typeof createFakeHost>[]
  readonly doc?: Partial<TuiSettingsDoc>
  readonly columns?: number
  readonly buildArgv?: (spec: CompanionTargetSpec) => readonly string[] | undefined
}) {
  const state = {
    doc: docFor(options.doc),
    columns: options.columns ?? 140,
    notifications: [] as NotificationRecord[],
    diagnostics: [] as DiagRecord[],
  }
  const diag: Diag = {
    debug: (message, fields) => { state.diagnostics.push({ level: 'debug', message, ...(fields === undefined ? {} : { fields }) }) },
    info: (message, fields) => { state.diagnostics.push({ level: 'info', message, ...(fields === undefined ? {} : { fields }) }) },
    warn: (message, fields) => { state.diagnostics.push({ level: 'warn', message, ...(fields === undefined ? {} : { fields }) }) },
    error: (message, fields) => { state.diagnostics.push({ level: 'error', message, ...(fields === undefined ? {} : { fields }) }) },
    dispose: () => {},
  }
  const tuiSettings: TuiSettingsConfig = {
    get: () => state.doc,
    replace: (next) => { state.doc = next },
  }
  const controller = createCompanionPaneController({
    adapters: options.hosts.map(host => host.adapter),
    env: {},
    columns: () => state.columns,
    tuiSettings,
    buildArgv: options.buildArgv ?? (spec => ['companion', spec.targetKey]),
    diag,
    notify: (message, level) => { state.notifications.push({ message, level }) },
  })
  return { controller, state }
}

function makeSpec(
  targetKey: string,
  slotClass: CompanionSlotClass = 'interactive',
  onFullscreen?: () => Promise<void>,
  panelId = 'job',
  extra?: Partial<CompanionTargetSpec>,
): { readonly spec: CompanionTargetSpec; readonly fullscreenCalls: () => number } {
  let calls = 0
  return {
    spec: {
      targetKey,
      panelId,
      slotClass,
      title: targetKey,
      cwd: '/work',
      payload: { kind: 'job', sessionId: 's1', jobId: targetKey },
      openFullscreen: async () => {
        calls += 1
        if (onFullscreen !== undefined) await onFullscreen()
      },
      ...extra,
    },
    fullscreenCalls: () => calls,
  }
}

test('warmProbe is single-flight and canSplitRight never respawns pending probes', async () => {
  const gate = deferred<PaneHostProbeResult | undefined>()
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probeResult: probeFor('wezterm', 'terminal'),
    probe: async () => await gate.promise,
  })
  const { controller } = createHarness({
    hosts: [host],
    doc: { companionHost: 'wezterm', companionOpenMode: 'split' },
  })
  const first = controller.warmProbe('wezterm')
  const second = controller.warmProbe('wezterm')
  assert.equal(first, second)
  assert.equal(host.calls.probe.length, 1)
  for (let index = 0; index < 10; index += 1) {
    assert.equal(controller.canSplitRight(), false)
  }
  assert.equal(host.calls.probe.length, 1)
  gate.resolve(probeFor('wezterm', 'terminal'))
  assert.ok(await first)
  await flushUntil(() => controller.canSplitRight())
  assert.equal(controller.canSplitRight(), true)
  assert.equal(host.calls.probe.length, 1)
})

test('switching companionHost aborts the old probe and discards its result by epoch', async () => {
  const gateWez = deferred<PaneHostProbeResult | undefined>()
  const gateRex = deferred<PaneHostProbeResult | undefined>()
  let oldAborted = false
  const wez = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probe: async (signal) => {
      signal?.addEventListener('abort', () => { oldAborted = true })
      return await gateWez.promise
    },
  })
  const rex = createFakeHost({
    id: 'rex',
    tier: 'terminal',
    probeResult: probeFor('rex', 'terminal'),
    probe: async () => await gateRex.promise,
  })
  const { controller, state } = createHarness({
    hosts: [wez, rex],
    doc: { companionHost: 'wezterm', companionOpenMode: 'split' },
  })
  const oldProbe = controller.warmProbe('wezterm')
  state.doc = docFor({ companionHost: 'rex', companionOpenMode: 'split' })
  const newProbe = controller.warmProbe('rex')
  assert.equal(oldAborted, true, 'the superseded probe signal is aborted')
  assert.notEqual(oldProbe, newProbe)
  gateRex.resolve(probeFor('rex', 'terminal'))
  assert.equal((await newProbe)?.adapter.id, 'rex')
  gateWez.resolve(probeFor('wezterm', 'terminal'))
  assert.equal(await oldProbe, undefined, 'the old epoch result is discarded')
  await flushUntil(() => controller.canSplitRight())
  assert.equal(controller.canSplitRight(), true)
  assert.equal(wez.calls.probe.length, 1)
  assert.equal(rex.calls.probe.length, 1)
})

test('changing companionHost while open awaits probing settles on the live host', async () => {
  const oldGate = deferred<PaneHostProbeResult | undefined>()
  const wez = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probeResult: probeFor('wezterm', 'terminal'),
    probe: async () => await oldGate.promise,
  })
  const rex = createFakeHost({ id: 'rex', tier: 'terminal', probeResult: probeFor('rex', 'terminal') })
  const harness = createHarness({
    hosts: [wez, rex],
    doc: { companionHost: 'wezterm', companionOpenMode: 'split' },
  })
  const openingSpec = makeSpec('job:switch-superseded')
  const opening = harness.controller.open(openingSpec.spec)
  await flushUntil(() => wez.calls.probe.length === 1)
  harness.state.doc = docFor({ companionHost: 'rex', companionOpenMode: 'split' })
  assert.equal(harness.controller.canSplitRight(), false)
  await flushUntil(() => rex.calls.probe.length === 1)
  oldGate.reject(cancellationError('superseded'))
  assert.deepEqual(await opening, { kind: 'opened-pane', host: 'rex', paneId: 'rex-p1' })
  assert.equal(wez.calls.split.length, 0)
  assert.equal(rex.calls.split.length, 1)
  assert.equal(openingSpec.fullscreenCalls(), 0)
  assert.equal(harness.state.notifications.length, 0)

  const staleGate = deferred<PaneHostProbeResult | undefined>()
  const staleWez = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probe: async () => await staleGate.promise,
  })
  const liveRex = createFakeHost({ id: 'rex', tier: 'terminal', probeResult: probeFor('rex', 'terminal') })
  const staleHarness = createHarness({
    hosts: [staleWez, liveRex],
    doc: { companionHost: 'wezterm', companionOpenMode: 'split' },
  })
  const staleSpec = makeSpec('job:switch-stale')
  const staleOpening = staleHarness.controller.open(staleSpec.spec)
  await flushUntil(() => staleWez.calls.probe.length === 1)
  staleHarness.state.doc = docFor({ companionHost: 'rex', companionOpenMode: 'split' })
  staleGate.resolve(probeFor('wezterm', 'terminal'))
  assert.deepEqual(await staleOpening, { kind: 'opened-pane', host: 'rex', paneId: 'rex-p1' })
  assert.equal(staleWez.calls.split.length, 0)
  assert.equal(liveRex.calls.split.length, 1)
  assert.equal(staleHarness.state.notifications.length, 0)

  const abaGate = deferred<PaneHostProbeResult | undefined>()
  let wezProbeCount = 0
  const abaWez = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probe: async () => {
      wezProbeCount += 1
      return wezProbeCount === 1 ? await abaGate.promise : probeFor('wezterm', 'terminal')
    },
  })
  const abaRex = createFakeHost({ id: 'rex', tier: 'terminal', probeResult: probeFor('rex', 'terminal') })
  const abaHarness = createHarness({
    hosts: [abaWez, abaRex],
    doc: { companionHost: 'wezterm', companionOpenMode: 'split' },
  })
  const abaSpec = makeSpec('job:switch-aba')
  const abaOpening = abaHarness.controller.open(abaSpec.spec)
  await flushUntil(() => wezProbeCount === 1)
  abaHarness.state.doc = docFor({ companionHost: 'rex', companionOpenMode: 'split' })
  abaHarness.controller.canSplitRight()
  await flushUntil(() => abaRex.calls.probe.length === 1)
  abaHarness.state.doc = docFor({ companionHost: 'wezterm', companionOpenMode: 'split' })
  abaHarness.controller.canSplitRight()
  await flushUntil(() => wezProbeCount === 2)
  abaGate.reject(cancellationError('superseded twice'))
  assert.deepEqual(await abaOpening, { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p1' })
  assert.equal(abaRex.calls.split.length, 0)
  assert.equal(abaHarness.state.notifications.length, 0)
})

test('mode and width changes while a probe is pending are re-read before splitting', async () => {
  for (const label of ['fullscreen', 'narrow'] as const) {
    const gate = deferred<PaneHostProbeResult | undefined>()
    const host = createFakeHost({
      id: 'wezterm',
      tier: 'terminal',
      probe: async () => await gate.promise,
    })
    const harness = createHarness({
      hosts: [host],
      doc: { companionOpenMode: 'auto', companionHost: 'wezterm' },
      columns: 140,
    })
    const spec = makeSpec(`job:probe-${label}`)
    const opening = harness.controller.open(spec.spec)
    await flushUntil(() => host.calls.probe.length === 1)
    if (label === 'fullscreen') {
      harness.state.doc = docFor({ companionOpenMode: 'fullscreen', companionHost: 'wezterm' })
    } else {
      harness.state.columns = 100
    }
    gate.resolve(probeFor('wezterm', 'terminal'))
    assert.deepEqual(await opening, {
      kind: 'opened-fullscreen',
      reason: label === 'fullscreen' ? 'mode-fullscreen' : 'narrow',
    })
    assert.equal(spec.fullscreenCalls(), 1)
    assert.equal(host.calls.split.length, 0)
  }
})

test('mode and width gate split versus fullscreen, and forceFullscreen bypasses probing', async () => {
  const host = createFakeHost({ id: 'wezterm', tier: 'terminal', probeResult: probeFor('wezterm', 'terminal') })
  const harness = createHarness({ hosts: [host], doc: { companionOpenMode: 'auto', companionMinColumns: '120' }, columns: 140 })
  const autoSpec = makeSpec('job:auto')
  const opened = await harness.controller.open(autoSpec.spec)
  assert.deepEqual(opened, { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p1' })
  assert.deepEqual(host.calls.split[0], {
    anchorPaneId: 'anchor',
    auxId: undefined,
    direction: 'right',
    sizePercent: 45,
    cwd: '/work',
    title: 'job:auto',
    focus: true,
    argv: ['companion', 'job:auto'],
  })

  const narrowHost = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const narrow = createHarness({ hosts: [narrowHost], doc: { companionOpenMode: 'auto' }, columns: 100 })
  const narrowSpec = makeSpec('job:narrow')
  assert.deepEqual(await narrow.controller.open(narrowSpec.spec), { kind: 'opened-fullscreen', reason: 'narrow' })
  assert.equal(narrowSpec.fullscreenCalls(), 1)
  assert.equal(narrowHost.calls.probe.length, 0)
  assert.equal(narrowHost.calls.split.length, 0)

  const splitHost = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const splitHarness = createHarness({ hosts: [splitHost], doc: { companionOpenMode: 'split' }, columns: 40 })
  assert.equal(splitHarness.controller.canSplitRight(), false)
  await splitHarness.controller.warmProbe('wezterm')
  assert.equal(splitHarness.controller.canSplitRight(), true, 'split mode skips minColumns')
  assert.equal((await splitHarness.controller.open(makeSpec('job:split').spec)).kind, 'opened-pane')
  assert.equal(splitHarness.state.notifications.length, 0)

  const noHost = createFakeHost({ id: 'wezterm', tier: 'terminal', probe: async () => undefined })
  const missing = createHarness({ hosts: [noHost], doc: { companionOpenMode: 'split' }, columns: 40 })
  const missingSpec = makeSpec('job:missing')
  assert.deepEqual(await missing.controller.open(missingSpec.spec), { kind: 'opened-fullscreen', reason: 'no-host' })
  assert.equal(missingSpec.fullscreenCalls(), 1)
  assert.deepEqual(missing.state.notifications, [{
    message: 'No supported companion pane host available — opening fullscreen.',
    level: 'info',
  }])

  const fullscreenHost = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const fullscreen = createHarness({ hosts: [fullscreenHost], doc: { companionOpenMode: 'fullscreen' } })
  const fullscreenSpec = makeSpec('job:full')
  assert.deepEqual(await fullscreen.controller.open(fullscreenSpec.spec), {
    kind: 'opened-fullscreen', reason: 'mode-fullscreen',
  })
  assert.equal(fullscreenHost.calls.probe.length, 0)
  assert.equal(fullscreenHost.calls.split.length, 0)

  const forcedHost = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const forced = createHarness({ hosts: [forcedHost], doc: { companionOpenMode: 'auto' }, columns: 140 })
  const forcedSpec = makeSpec('job:forced')
  assert.deepEqual(await forced.controller.open(forcedSpec.spec, { forceFullscreen: true }), {
    kind: 'opened-fullscreen', reason: 'forced',
  })
  assert.equal(forcedHost.calls.probe.length, 0)
  assert.equal(forcedHost.calls.split.length, 0)
})

test('a queued open re-reads live mode and width before splitting', async () => {
  for (const [label, change, reason] of [
    ['fullscreen mode', (state: { doc: TuiSettingsDoc }) => { state.doc = docFor({ companionOpenMode: 'fullscreen' }) }, 'mode-fullscreen'],
    ['narrow width', (state: { columns: number }) => { state.columns = 100 }, 'narrow'],
  ] as const) {
    const gate = deferred<PaneHandle>()
    const started = deferred<void>()
    const host = createFakeHost({
      id: 'wezterm',
      tier: 'terminal',
      split: async () => {
        started.resolve()
        return await gate.promise
      },
    })
    const harness = createHarness({
      hosts: [host],
      doc: { companionOpenMode: 'auto', companionHost: 'wezterm' },
      columns: 140,
    })
    const firstSpec = makeSpec('job:first')
    const secondSpec = makeSpec('job:second')
    const first = harness.controller.open(firstSpec.spec)
    await started.promise
    const second = harness.controller.open(secondSpec.spec)
    change(harness.state as never)
    gate.resolve({ host: 'wezterm', paneId: 'wezterm-p1' })
    assert.equal((await first).kind, 'opened-pane')
    assert.deepEqual(await second, { kind: 'opened-fullscreen', reason }, label)
    assert.equal(secondSpec.fullscreenCalls(), 1)
    assert.equal(host.calls.split.length, 1, `${label}: the queued split never runs`)
  }
})

test('open deduplicates in-flight targets and serializes readonly slots without poisoning the chain', async () => {
  const gate = deferred<PaneHandle>()
  const started = deferred<void>()
  let splitCount = 0
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    split: async () => {
      splitCount += 1
      if (splitCount === 1) {
        started.resolve()
        return await gate.promise
      }
      return { host: 'wezterm', paneId: 'wezterm-p2' }
    },
  })
  const harness = createHarness({ hosts: [host] })
  const firstSpec = makeSpec('job:a', 'readonly-inspector')
  const first = harness.controller.open(firstSpec.spec)
  await started.promise
  assert.deepEqual(await harness.controller.open(makeSpec('job:a').spec), { kind: 'deduped-in-flight' })
  const secondSpec = makeSpec('job:b', 'readonly-inspector')
  const second = harness.controller.open(secondSpec.spec)
  assert.equal(host.calls.split.length, 1, 'a queued readonly open waits for the active pane phase')
  gate.resolve({ host: 'wezterm', paneId: 'wezterm-p1' })
  assert.deepEqual(await first, { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p1' })
  assert.deepEqual(await second, { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p2' })
  assert.deepEqual(host.calls.close, [{ host: 'wezterm', paneId: 'wezterm-p1' }])
  assert.equal(host.calls.split.length, 2)
})

test('a split failure releases the lock before fullscreen and never poisons a later target', async () => {
  const fullscreenStarted = deferred<void>()
  const fullscreenGate = deferred<void>()
  let splitCount = 0
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    split: async () => {
      splitCount += 1
      if (splitCount === 1) {
        throw new PaneHostError('wezterm', 'no-space', 'no space for a new pane')
      }
      return { host: 'wezterm', paneId: 'wezterm-p2' }
    },
  })
  const harness = createHarness({ hosts: [host] })
  const failingSpec = makeSpec('job:failing', 'interactive', async () => {
    fullscreenStarted.resolve()
    await fullscreenGate.promise
  })
  const failing = harness.controller.open(failingSpec.spec)
  await fullscreenStarted.promise
  const next = harness.controller.open(makeSpec('job:next').spec)
  assert.deepEqual(await next, { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p2' })
  fullscreenGate.resolve()
  assert.deepEqual(await failing, { kind: 'opened-fullscreen', reason: 'split-failed' })
  assert.equal(failingSpec.fullscreenCalls(), 1)
  assert.equal(harness.state.notifications.length, 1)
  assert.equal(harness.state.notifications[0]?.level, 'warning')
  assert.match(harness.state.notifications[0]?.message ?? '', /no space for a new pane/u)
  assert.ok(harness.state.diagnostics.some(line => line.level === 'warn' && line.message.includes('split failed')))
})

test('invalid buildArgv fails closed to split-failed fullscreen without invoking the adapter split', async () => {
  for (const argv of [undefined, ['only-one']] as const) {
    const host = createFakeHost({ id: 'wezterm', tier: 'terminal' })
    const harness = createHarness({ hosts: [host], buildArgv: () => argv })
    const spec = makeSpec('job:bad-argv')
    assert.deepEqual(await harness.controller.open(spec.spec), { kind: 'opened-fullscreen', reason: 'split-failed' })
    assert.equal(spec.fullscreenCalls(), 1)
    assert.equal(host.calls.split.length, 0)
    assert.ok(harness.state.diagnostics.some(line => line.level === 'warn'))
  }
})

test('same-target focus, dead self-heal, in-place replacement and closure fallback preserve slots', async () => {
  const alive = new Set<string>()
  let next = 1
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    split: async () => {
      const paneId = `wezterm-p${next++}`
      alive.add(paneId)
      return { host: 'wezterm', paneId }
    },
    isAlive: async handle => alive.has(handle.paneId),
  })
  const harness = createHarness({ hosts: [host] })
  const key = makeSpec('job:key', 'readonly-inspector')
  assert.deepEqual(await harness.controller.open(key.spec), { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p1' })
  assert.deepEqual(await harness.controller.open(key.spec), { kind: 'focused-existing', host: 'wezterm', paneId: 'wezterm-p1' })
  assert.deepEqual(host.calls.focus, [{ host: 'wezterm', paneId: 'wezterm-p1' }])
  assert.equal(host.calls.split.length, 1)
  alive.delete('wezterm-p1')
  assert.deepEqual(await harness.controller.open(key.spec), { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p2' })
  assert.equal(host.calls.split.length, 2)

  let inPlaceCount = 0
  const inPlaceHost = createFakeHost({
    id: 'zellij',
    tier: 'multiplexer',
    probeResult: probeFor('zellij', 'multiplexer', { supportsInPlaceReplace: true, supportsSizePercent: false, supportsSplitFromAnchor: false }),
    split: async () => {
      inPlaceCount += 1
      if (inPlaceCount === 3) throw new Error('replacement failed')
      return { host: 'zellij', paneId: `terminal_${inPlaceCount}` }
    },
  })
  const inPlace = createHarness({ hosts: [inPlaceHost], doc: { companionHost: 'zellij' } })
  assert.equal((await inPlace.controller.open(makeSpec('job:a', 'readonly-inspector').spec)).kind, 'opened-pane')
  assert.deepEqual(await inPlace.controller.open(makeSpec('job:b', 'readonly-inspector').spec), {
    kind: 'opened-pane', host: 'zellij', paneId: 'terminal_2',
  })
  assert.equal(inPlaceHost.calls.split[1]?.replacePaneId, 'terminal_1')
  assert.equal(inPlaceHost.calls.split[1]?.direction, 'right')
  assert.equal(inPlaceHost.calls.split[1]?.focus, true)
  const failing = makeSpec('job:c', 'readonly-inspector')
  assert.deepEqual(await inPlace.controller.open(failing.spec), { kind: 'opened-fullscreen', reason: 'split-failed' })
  assert.equal(failing.fullscreenCalls(), 1)
  assert.equal(inPlaceHost.calls.split[2]?.replacePaneId, 'terminal_2')
  assert.deepEqual(await inPlace.controller.open(makeSpec('job:d', 'readonly-inspector').spec), {
    kind: 'opened-pane', host: 'zellij', paneId: 'terminal_4',
  })
  assert.equal(inPlaceHost.calls.split[3]?.replacePaneId, undefined)
  assert.equal(inPlaceHost.calls.split[3]?.anchorPaneId, 'anchor')
  assert.equal(inPlaceHost.calls.split[3]?.sizePercent, 45)

  const closeFailureHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    close: async () => { throw new PaneHostError('wezterm', 'command-failed', 'pane already gone') },
  })
  const closeFailure = createHarness({ hosts: [closeFailureHost] })
  assert.equal((await closeFailure.controller.open(makeSpec('job:ro1', 'readonly-inspector').spec)).kind, 'opened-pane')
  assert.deepEqual(await closeFailure.controller.open(makeSpec('job:ro2', 'readonly-inspector').spec), {
    kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p2',
  })
  assert.equal(closeFailureHost.calls.close.length, 1)
  assert.ok(closeFailure.state.diagnostics.some(line => line.level === 'debug' && line.message.includes('close failed')))
})

test('an isAlive failure keeps the tracked pane and never splits a duplicate', async () => {
  let aliveQueryFails = false
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    isAlive: async () => {
      if (aliveQueryFails) throw new PaneHostError('wezterm', 'timeout', 'wezterm list timed out')
      return true
    },
  })
  const h = createHarness({ hosts: [host] })
  const spec = makeSpec('job:keep')
  assert.equal((await h.controller.open(spec.spec)).kind, 'opened-pane')
  aliveQueryFails = true
  assert.deepEqual(await h.controller.open(spec.spec), {
    kind: 'opened-fullscreen',
    reason: 'split-failed',
  }, 'the unconfirmed liveness check falls back without claiming the pane is dead')
  assert.equal(host.calls.split.length, 1, 'no duplicate pane is split for the still-tracked target')
  assert.equal(host.calls.close.length, 0, 'the still-tracked pane is never closed')
  aliveQueryFails = false
  assert.deepEqual(await h.controller.open(spec.spec), {
    kind: 'focused-existing', host: 'wezterm', paneId: 'wezterm-p1',
  }, 'the retained entry is still tracked after the failed liveness query')
  assert.equal(host.calls.split.length, 1)
})

test('a transient isAlive failure keeps every tracked pane for the next surviving anchor', async () => {
  let aliveQueryFails = false
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    isAlive: async () => {
      if (aliveQueryFails) throw new PaneHostError('wezterm', 'command-failed', 'wezterm list failed')
      return true
    },
  })
  const h = createHarness({ hosts: [host] })
  assert.equal((await h.controller.open(makeSpec('job:i1').spec)).kind, 'opened-pane')
  assert.equal((await h.controller.open(makeSpec('job:i2').spec)).kind, 'opened-pane')
  assert.equal(host.calls.split.length, 2)
  aliveQueryFails = true
  assert.deepEqual(await h.controller.open(makeSpec('job:i3').spec), {
    kind: 'opened-fullscreen',
    reason: 'split-failed',
  })
  assert.equal(host.calls.split.length, 2, 'a failed sweep splits nothing and drops no entry')
  aliveQueryFails = false
  const retried = await h.controller.open(makeSpec('job:i3').spec)
  assert.equal(retried.kind, 'opened-pane')
  assert.equal(host.calls.split[2]?.anchorPaneId, 'wezterm-p2',
    'both retained panes survive the transient failure and supply the surviving anchor')
})

test('interactive panes stack without a cap and use the last surviving pane as anchor', async () => {
  const dead = new Set<string>()
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    isAlive: async handle => !dead.has(handle.paneId),
  })
  const harness = createHarness({ hosts: [host] })
  for (const key of ['job:i1', 'job:i2', 'job:i3']) {
    assert.equal((await harness.controller.open(makeSpec(key).spec)).kind, 'opened-pane')
  }
  assert.equal(host.calls.split.length, 3)
  assert.deepEqual(
    host.calls.split.map(request => [request.anchorPaneId, request.direction, request.sizePercent]),
    [
      ['anchor', 'right', 45],
      ['wezterm-p1', 'down', undefined],
      ['wezterm-p2', 'down', undefined],
    ],
  )
  dead.add('wezterm-p3')
  assert.deepEqual(await harness.controller.open(makeSpec('job:i4').spec), {
    kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p4',
  })
  assert.deepEqual(
    [host.calls.split[3]?.anchorPaneId, host.calls.split[3]?.direction, host.calls.split[3]?.sizePercent],
    ['wezterm-p2', 'down', undefined],
  )

  const mixedHost = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const mixed = createHarness({ hosts: [mixedHost] })
  assert.equal((await mixed.controller.open(makeSpec('job:interactive').spec)).kind, 'opened-pane')
  assert.equal((await mixed.controller.open(makeSpec('job:readonly', 'readonly-inspector').spec)).kind, 'opened-pane')
  assert.deepEqual(
    [mixedHost.calls.split[1]?.anchorPaneId, mixedHost.calls.split[1]?.direction, mixedHost.calls.split[1]?.sizePercent],
    ['wezterm-p1', 'down', undefined],
  )
})

test('switching host purges old-host handles without closing them or passing them to the new host', async () => {
  const first = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const second = createFakeHost({ id: 'rex', tier: 'terminal', probeResult: probeFor('rex', 'terminal') })
  const harness = createHarness({ hosts: [first, second], doc: { companionHost: 'wezterm' } })
  assert.deepEqual(await harness.controller.open(makeSpec('job:key').spec), {
    kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p1',
  })
  harness.state.doc = docFor({ companionHost: 'rex' })
  assert.deepEqual(await harness.controller.open(makeSpec('job:key').spec), {
    kind: 'opened-pane', host: 'rex', paneId: 'rex-p1',
  })
  assert.equal(first.calls.close.length, 0)
  assert.equal(first.calls.isAlive.length, 0)
  assert.equal(second.calls.isAlive.length, 0)
  assert.equal(second.calls.focus.length, 0)
  assert.equal(second.calls.split.length, 1)
})

test('dispose rejects every lifecycle path as cancellation with zero notify, fullscreen or close', async () => {
  const after = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const afterHarness = createHarness({ hosts: [after] })
  assert.equal((await afterHarness.controller.open(makeSpec('job:open').spec)).kind, 'opened-pane')
  afterHarness.controller.dispose()
  afterHarness.controller.dispose()
  const lateSpec = makeSpec('job:late')
  await assert.rejects(afterHarness.controller.open(lateSpec.spec), error => isCancellation(error))
  assert.equal(lateSpec.fullscreenCalls(), 0)
  assert.equal(await afterHarness.controller.warmProbe('wezterm'), undefined)
  assert.equal(afterHarness.controller.canSplitRight(), false)
  assert.equal(afterHarness.state.notifications.length, 0)
  assert.equal(after.calls.close.length, 0)

  const splitGate = deferred<PaneHandle>()
  const splitStarted = deferred<void>()
  const splitHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    split: async () => {
      splitStarted.resolve()
      return await splitGate.promise
    },
  })
  const splitHarness = createHarness({ hosts: [splitHost] })
  const splitSpec = makeSpec('job:inflight-split')
  const splitPromise = splitHarness.controller.open(splitSpec.spec)
  await splitStarted.promise
  splitHarness.controller.dispose()
  splitGate.resolve({ host: 'wezterm', paneId: 'wezterm-p1' })
  await assert.rejects(splitPromise, error => isCancellation(error))
  assert.equal(splitSpec.fullscreenCalls(), 0)
  assert.equal(splitHarness.state.notifications.length, 0)
  assert.deepEqual(splitHost.calls.close, [{ host: 'wezterm', paneId: 'wezterm-p1' }],
    'a pane created after dispose is closed before cancellation propagates')

  const aliveStarted = deferred<void>()
  const aliveGate = deferred<boolean>()
  let blockAlive = false
  const aliveHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    isAlive: async () => {
      if (!blockAlive) return true
      aliveStarted.resolve()
      return await aliveGate.promise
    },
  })
  const aliveHarness = createHarness({ hosts: [aliveHost] })
  assert.equal((await aliveHarness.controller.open(makeSpec('job:existing').spec)).kind, 'opened-pane')
  blockAlive = true
  const aliveSpec = makeSpec('job:existing')
  const alivePromise = aliveHarness.controller.open(aliveSpec.spec)
  await aliveStarted.promise
  aliveHarness.controller.dispose()
  aliveGate.resolve(true)
  await assert.rejects(alivePromise, error => isCancellation(error))
  assert.equal(aliveSpec.fullscreenCalls(), 0)
  assert.equal(aliveHarness.state.notifications.length, 0)
  assert.equal(aliveHost.calls.close.length, 0)

  const queueGate = deferred<PaneHandle>()
  const queueStarted = deferred<void>()
  const queueHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    split: async () => {
      queueStarted.resolve()
      return await queueGate.promise
    },
  })
  const queueHarness = createHarness({ hosts: [queueHost] })
  const queueFirst = queueHarness.controller.open(makeSpec('job:queued-a').spec)
  await queueStarted.promise
  const queueSecondSpec = makeSpec('job:queued-b')
  const queueSecond = queueHarness.controller.open(queueSecondSpec.spec)
  const firstChecked = assert.rejects(queueFirst, error => isCancellation(error))
  const secondChecked = assert.rejects(queueSecond, error => isCancellation(error))
  queueHarness.controller.dispose()
  queueGate.resolve({ host: 'wezterm', paneId: 'wezterm-p1' })
  await Promise.all([firstChecked, secondChecked])
  assert.equal(queueSecondSpec.fullscreenCalls(), 0)
  assert.equal(queueHarness.state.notifications.length, 0)
  assert.deepEqual(queueHost.calls.close, [{ host: 'wezterm', paneId: 'wezterm-p1' }],
    'the queued first split returned after dispose is closed before its cancellation settles')
})

test('cancellation thrown by an adapter is never converted into fallback or notification', async () => {
  let cancelAlive = false
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    isAlive: async () => {
      if (cancelAlive) throw cancellationError('isAlive cancelled')
      return true
    },
  })
  const harness = createHarness({ hosts: [host] })
  assert.equal((await harness.controller.open(makeSpec('job:k').spec)).kind, 'opened-pane')
  cancelAlive = true
  const spec = makeSpec('job:k')
  await assert.rejects(harness.controller.open(spec.spec), error => isCancellation(error))
  assert.equal(spec.fullscreenCalls(), 0)
  assert.equal(harness.state.notifications.length, 0)
})

test('per-open cancellation skips split before dispatch and closes a pane created after abort', async () => {
  const probeGate = deferred<PaneHostProbeResult | undefined>()
  const probeHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probe: async () => await probeGate.promise,
  })
  const probeHarness = createHarness({
    hosts: [probeHost],
    doc: { companionHost: 'wezterm', companionOpenMode: 'split' },
  })
  const probeSpec = makeSpec('job:cancel-probe')
  const probeAbort = new AbortController()
  const probeOpening = probeHarness.controller.open(probeSpec.spec, { signal: probeAbort.signal })
  await flushUntil(() => probeHost.calls.probe.length === 1)
  probeAbort.abort()
  probeGate.resolve(probeFor('wezterm', 'terminal'))
  await assert.rejects(probeOpening, error => isCancellation(error))
  assert.equal(probeHost.calls.split.length, 0, 'an aborted open never invokes adapter.split')
  assert.equal(probeSpec.fullscreenCalls(), 0)
  assert.equal(probeHarness.state.notifications.length, 0)

  const splitStarted = deferred<void>()
  const splitGate = deferred<PaneHandle>()
  const splitHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probeResult: probeFor('wezterm', 'terminal'),
    split: async () => {
      splitStarted.resolve()
      return await splitGate.promise
    },
  })
  const splitHarness = createHarness({
    hosts: [splitHost],
    doc: { companionHost: 'wezterm', companionOpenMode: 'split' },
  })
  const splitSpec = makeSpec('job:cancel-split')
  const splitAbort = new AbortController()
  const splitOpening = splitHarness.controller.open(splitSpec.spec, { signal: splitAbort.signal })
  await splitStarted.promise
  splitAbort.abort()
  splitGate.resolve({ host: 'wezterm', paneId: 'wezterm-p1' })
  await assert.rejects(splitOpening, error => isCancellation(error))
  assert.deepEqual(splitHost.calls.close, [{ host: 'wezterm', paneId: 'wezterm-p1' }],
    'a pane created after per-open cancellation is closed')
  assert.equal(splitSpec.fullscreenCalls(), 0)
  assert.equal(splitHarness.state.notifications.length, 0)
})

test('all four built-in panels are gated independently through the gated router', async () => {
  const host = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const harness = createHarness({
    hosts: [host],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  let blocked = false
  const router = createGatedCompanionRouter(() => harness.controller, () => blocked)
  await harness.controller.warmProbe('wezterm')
  for (const panelId of ['terminal', 'job', 'subagent', 'side']) {
    blocked = true
    assert.equal(router.canSplitRight(panelId), false, `${panelId}: blocked router never splits`)
    blocked = false
    harness.state.doc = docFor({ companionOpenMode: 'split', companionHost: 'wezterm', companionDisabledPanels: panelId })
    assert.equal(router.canSplitRight(panelId), false, `${panelId}: disabled panel never splits`)
    for (const other of ['terminal', 'job', 'subagent', 'side']) {
      if (other === panelId) continue
      assert.equal(router.canSplitRight(other), true, `${other}: remains enabled`)
    }
    const beforeSplits = host.calls.split.length
    const disabledSpec = makeSpec(`job:disabled-${panelId}`, 'interactive', undefined, panelId)
    assert.deepEqual(await router.open(disabledSpec.spec), {
      kind: 'opened-fullscreen',
      reason: 'panel-disabled',
    })
    assert.equal(disabledSpec.fullscreenCalls(), 1)
    assert.equal(host.calls.split.length, beforeSplits)
    const enabledSpec = makeSpec(`job:enabled-${panelId}`, 'interactive', undefined, panelId === 'terminal' ? 'side' : 'terminal')
    assert.equal((await router.open(enabledSpec.spec)).kind, 'opened-pane')
    assert.equal(host.calls.split.length, beforeSplits + 1)
  }
})

test('disabling a panel while probing is in flight falls back to panel-disabled fullscreen', async () => {
  const gate = deferred<PaneHostProbeResult | undefined>()
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probe: async () => await gate.promise,
  })
  const harness = createHarness({
    hosts: [host],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  const spec = makeSpec('job:toctou', 'interactive', undefined, 'job')
  const opening = harness.controller.open(spec.spec)
  await flushUntil(() => host.calls.probe.length === 1)
  harness.state.doc = docFor({ companionOpenMode: 'split', companionHost: 'wezterm', companionDisabledPanels: 'job' })
  gate.resolve(probeFor('wezterm', 'terminal'))
  assert.deepEqual(await opening, { kind: 'opened-fullscreen', reason: 'panel-disabled' })
  assert.equal(spec.fullscreenCalls(), 1)
  assert.equal(host.calls.split.length, 0)
})

test('probeStatus and subscribeProbeChange notify after the state commit on start, settle and error', async () => {
  const gate = deferred<PaneHostProbeResult | undefined>()
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probe: async () => await gate.promise,
  })
  const harness = createHarness({
    hosts: [host],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  assert.deepEqual(harness.controller.probeStatus(), { hostSetting: 'wezterm', state: 'idle' })
  const observed: Array<{ readonly hostSetting: string; readonly state: string; readonly hostId?: string }> = []
  const unsubscribe = harness.controller.subscribeProbeChange(() => {
    observed.push(harness.controller.probeStatus())
  })
  const probe = harness.controller.warmProbe('wezterm')
  assert.equal(observed.length, 1)
  assert.deepEqual(observed[0], { hostSetting: 'wezterm', state: 'probing' })
  gate.resolve(probeFor('wezterm', 'terminal'))
  assert.equal((await probe)?.adapter.id, 'wezterm')
  assert.equal(observed.length, 2)
  assert.deepEqual(observed[1], { hostSetting: 'wezterm', state: 'ready', hostId: 'wezterm' })
  unsubscribe()

  const errorGate = deferred<PaneHostProbeResult | undefined>()
  const errorHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probe: async () => await errorGate.promise,
  })
  const errorHarness = createHarness({
    hosts: [errorHost],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  const errorObserved: string[] = []
  errorHarness.controller.subscribeProbeChange(() => {
    errorObserved.push(errorHarness.controller.probeStatus().state)
  })
  const failing = errorHarness.controller.warmProbe('wezterm')
  errorGate.reject(new Error('probe exploded'))
  assert.equal(await failing, undefined)
  assert.deepEqual(errorObserved, ['probing', 'idle'])
  assert.equal(errorHarness.controller.probeStatus().state, 'idle')
  assert.equal(errorHarness.controller.canSplitRight('job'), false)
})

test('superseded probes never emit a settlement notification and dispose notifies unavailable once', async () => {
  const wezGate = deferred<PaneHostProbeResult | undefined>()
  const rexGate = deferred<PaneHostProbeResult | undefined>()
  const wez = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    probe: async () => await wezGate.promise,
  })
  const rex = createFakeHost({
    id: 'rex',
    tier: 'terminal',
    probe: async () => await rexGate.promise,
  })
  const harness = createHarness({
    hosts: [wez, rex],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  const observed: Array<{ readonly hostSetting: string; readonly state: string; readonly hostId?: string }> = []
  const throwing = () => { throw new Error('listener failed') }
  harness.controller.subscribeProbeChange(throwing)
  harness.controller.subscribeProbeChange(() => {
    observed.push(harness.controller.probeStatus())
  })
  const oldProbe = harness.controller.warmProbe('wezterm')
  assert.deepEqual(observed[0], { hostSetting: 'wezterm', state: 'probing' })
  harness.state.doc = docFor({ companionOpenMode: 'split', companionHost: 'rex' })
  const newProbe = harness.controller.warmProbe('rex')
  assert.deepEqual(observed[1], { hostSetting: 'rex', state: 'probing' })
  rexGate.resolve(probeFor('rex', 'terminal'))
  assert.equal((await newProbe)?.adapter.id, 'rex')
  assert.equal(observed.length, 3)
  assert.deepEqual(observed[2], { hostSetting: 'rex', state: 'ready', hostId: 'rex' })
  wezGate.resolve(probeFor('wezterm', 'terminal'))
  assert.equal(await oldProbe, undefined)
  await Promise.resolve()
  assert.equal(observed.length, 3, 'the superseded probe emits no settlement notification')
  assert.ok(harness.state.diagnostics.some(line => line.level === 'warn'
    && line.message.includes('probe listener failed')))

  let disposeNotifications = 0
  let disposedSnapshot: ReturnType<typeof harness.controller.probeStatus> | undefined
  harness.controller.subscribeProbeChange(() => {
    disposeNotifications += 1
    disposedSnapshot = harness.controller.probeStatus()
  })
  harness.controller.dispose()
  assert.equal(disposeNotifications, 1)
  assert.deepEqual(disposedSnapshot, { hostSetting: 'rex', state: 'unavailable' })
  harness.controller.dispose()
  assert.equal(disposeNotifications, 1)
  assert.equal(await harness.controller.warmProbe('rex'), undefined)
  assert.equal(disposeNotifications, 1)
})

test('evict removes only the tracked entry so the next open splits instead of focusing it', async () => {
  const host = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const harness = createHarness({ hosts: [host], doc: { companionOpenMode: 'split', companionHost: 'wezterm' } })
  const spec = makeSpec('job:evict')
  assert.deepEqual(await harness.controller.open(spec.spec), { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p1' })
  harness.controller.evict('job:evict')
  assert.deepEqual(await harness.controller.open(spec.spec), { kind: 'opened-pane', host: 'wezterm', paneId: 'wezterm-p2' })
  assert.equal(host.calls.split.length, 2)
  assert.equal(host.calls.focus.length, 0)
  assert.equal(host.calls.isAlive.length, 0)
  assert.equal(host.calls.close.length, 0, 'eviction never closes the external pane')
  harness.controller.evict('missing-key')
})

test('prepareSplit is skipped for focus and liveness cancellation and rolls back on invalid argv', async () => {
  const host = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  let buildArgv: (spec: CompanionTargetSpec) => readonly string[] | undefined = spec => ['companion', spec.targetKey]
  const harness = createHarness({
    hosts: [host],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
    buildArgv: spec => buildArgv(spec),
  })
  let prepareCalls = 0
  let rollbacks = 0
  const preparedSpec = (key: string): CompanionTargetSpec => ({
    ...makeSpec(key, 'readonly-inspector').spec,
    prepareSplit: async () => {
      prepareCalls += 1
      return { payload: { kind: 'job', sessionId: 's1', jobId: 'prepared' }, rollback: () => { rollbacks += 1 } }
    },
  })
  const first = preparedSpec('job:prepared-first')
  assert.equal((await harness.controller.open(first)).kind, 'opened-pane')
  assert.equal(prepareCalls, 1)
  assert.equal(rollbacks, 0, 'a committed split keeps its prepared resource')
  assert.deepEqual(await harness.controller.open(first), {
    kind: 'focused-existing', host: 'wezterm', paneId: 'wezterm-p1',
  })
  assert.equal(prepareCalls, 1, 'focusing an existing pane never prepares a split')

  buildArgv = () => ['invalid-only-one']
  const invalid = preparedSpec('job:prepared-invalid')
  assert.deepEqual(await harness.controller.open(invalid), {
    kind: 'opened-fullscreen', reason: 'split-failed',
  })
  assert.equal(prepareCalls, 2)
  assert.equal(rollbacks, 1, 'invalid argv after prepareSplit rolls the resource back')

  const aliveGate = deferred<boolean>()
  let blockAlive = false
  const sweepHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    isAlive: async () => {
      if (!blockAlive) return true
      return await aliveGate.promise
    },
  })
  const sweepHarness = createHarness({
    hosts: [sweepHost],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  assert.equal((await sweepHarness.controller.open(makeSpec('job:sweep-anchor').spec)).kind, 'opened-pane')
  blockAlive = true
  let sweepPrepareCalls = 0
  let sweepRollbacks = 0
  const aborted = new AbortController()
  const sweepSpec: CompanionTargetSpec = {
    ...makeSpec('job:sweep-target', 'interactive').spec,
    prepareSplit: async () => {
      sweepPrepareCalls += 1
      return { payload: { kind: 'job', sessionId: 's1', jobId: 'sweep' }, rollback: () => { sweepRollbacks += 1 } }
    },
  }
  const sweepOpening = sweepHarness.controller.open(sweepSpec, { signal: aborted.signal })
  await flushUntil(() => sweepHost.calls.isAlive.length === 1)
  aborted.abort()
  aliveGate.resolve(true)
  await assert.rejects(sweepOpening, error => isCancellation(error))
  assert.equal(sweepPrepareCalls, 0, 'liveness-sweep cancellation never invokes prepareSplit')
  assert.equal(sweepRollbacks, 0)
})

test('prepareSplit returning undefined falls back to split-failed fullscreen', async () => {
  const host = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const harness = createHarness({ hosts: [host], doc: { companionOpenMode: 'split', companionHost: 'wezterm' } })
  const spec = makeSpec('job:prepare-declined', 'interactive', undefined, 'job', {
    prepareSplit: async () => undefined,
  })
  assert.deepEqual(await harness.controller.open(spec.spec), {
    kind: 'opened-fullscreen', reason: 'split-failed',
  })
  assert.equal(spec.fullscreenCalls(), 1)
  assert.equal(host.calls.split.length, 0)
})

test('supportsInPlaceReplace commits prepared splits and rolls back on error or cancellation', async () => {
  let splitCount = 0
  let nextSplit: ((request: PaneSplitRequest, signal?: AbortSignal) => Promise<PaneHandle>) | undefined
  const host = createFakeHost({
    id: 'zellij',
    tier: 'multiplexer',
    probeResult: probeFor('zellij', 'multiplexer', {
      supportsInPlaceReplace: true,
      supportsSizePercent: false,
      supportsSplitFromAnchor: false,
    }),
    split: async (request, signal) => {
      splitCount += 1
      if (nextSplit !== undefined) return await nextSplit(request, signal)
      return { host: 'zellij', paneId: `terminal_${splitCount}` }
    },
  })
  const argvPayloads: string[] = []
  const harness = createHarness({
    hosts: [host],
    doc: { companionOpenMode: 'split', companionHost: 'zellij' },
    buildArgv: spec => {
      const payload = spec.payload
      argvPayloads.push(payload?.kind === 'job' ? payload.jobId : 'other')
      return ['companion', spec.targetKey]
    },
  })
  assert.equal((await harness.controller.open(makeSpec('job:anchor', 'readonly-inspector').spec)).kind, 'opened-pane')
  let rollbacks = 0
  const preparedSpec = (key: string) => ({
    ...makeSpec(key, 'readonly-inspector').spec,
    prepareSplit: async () => ({
      payload: { kind: 'job' as const, sessionId: 's1', jobId: 'prepared' },
      rollback: () => { rollbacks += 1 },
    }),
  })
  assert.equal((await harness.controller.open(preparedSpec('job:prepared-ok'))).kind, 'opened-pane')
  assert.equal(rollbacks, 0, 'supportsInPlaceReplace success never rolls back')
  assert.equal(argvPayloads.at(-1), 'prepared', 'buildArgv receives the prepared payload')

  nextSplit = async () => { throw new Error('replacement failed') }
  const failedBase = makeSpec('job:prepared-fail', 'readonly-inspector')
  const failedSpec: CompanionTargetSpec = {
    ...failedBase.spec,
    prepareSplit: async () => ({
      payload: { kind: 'job', sessionId: 's1', jobId: 'prepared' },
      rollback: () => { rollbacks += 1 },
    }),
  }
  assert.deepEqual(await harness.controller.open(failedSpec), {
    kind: 'opened-fullscreen', reason: 'split-failed',
  })
  assert.equal(rollbacks, 1)
  assert.equal(failedBase.fullscreenCalls(), 1)
})

test('supportsInPlaceReplace prepared split rolls back when the open is aborted', async () => {
  let splitCall = 0
  const splitGate = deferred<PaneHandle>()
  const splitStarted = deferred<void>()
  const host = createFakeHost({
    id: 'zellij',
    tier: 'multiplexer',
    probeResult: probeFor('zellij', 'multiplexer', {
      supportsInPlaceReplace: true,
      supportsSizePercent: false,
      supportsSplitFromAnchor: false,
    }),
    split: async () => {
      splitCall += 1
      if (splitCall === 1) return { host: 'zellij', paneId: 'terminal_1' }
      splitStarted.resolve()
      return await splitGate.promise
    },
  })
  const harness = createHarness({
    hosts: [host],
    doc: { companionOpenMode: 'split', companionHost: 'zellij' },
  })
  assert.equal((await harness.controller.open(makeSpec('job:anchor', 'readonly-inspector').spec)).kind, 'opened-pane')
  let rollbacks = 0
  const abort = new AbortController()
  const spec: CompanionTargetSpec = {
    ...makeSpec('job:abort', 'readonly-inspector').spec,
    prepareSplit: async () => ({
      payload: { kind: 'job', sessionId: 's1', jobId: 'abort' },
      rollback: () => { rollbacks += 1 },
    }),
  }
  const opening = harness.controller.open(spec, { signal: abort.signal })
  await splitStarted.promise
  abort.abort()
  splitGate.resolve({ host: 'zellij', paneId: 'terminal_2' })
  await assert.rejects(opening, error => isCancellation(error))
  assert.deepEqual(host.calls.close, [{ host: 'zellij', paneId: 'terminal_2' }])
  assert.equal(rollbacks, 1)
  assert.equal(spec.openFullscreen !== undefined, true)
})

test('supportsInPlaceReplace false rolls back on close cancellation and split failure or cancellation', async () => {
  const closeCancelHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    close: async () => { throw cancellationError('close cancelled') },
  })
  const closeCancelHarness = createHarness({
    hosts: [closeCancelHost],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  assert.equal((await closeCancelHarness.controller.open(makeSpec('job:ro-anchor', 'readonly-inspector').spec)).kind, 'opened-pane')
  let closeRollbacks = 0
  const closeCancelSpec: CompanionTargetSpec = {
    ...makeSpec('job:ro-next', 'readonly-inspector').spec,
    prepareSplit: async () => ({
      payload: { kind: 'job', sessionId: 's1', jobId: 'ro-next' },
      rollback: () => { closeRollbacks += 1 },
    }),
  }
  await assert.rejects(closeCancelHarness.controller.open(closeCancelSpec), error => isCancellation(error))
  assert.equal(closeRollbacks, 1)
  assert.equal(closeCancelSpec.openFullscreen !== undefined, true)

  let splitCount = 0
  const splitFailHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    split: async () => {
      splitCount += 1
      if (splitCount === 1) return { host: 'wezterm', paneId: 'wezterm-p1' }
      throw new PaneHostError('wezterm', 'no-space', 'split failed')
    },
  })
  const splitFailHarness = createHarness({
    hosts: [splitFailHost],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  assert.equal((await splitFailHarness.controller.open(makeSpec('job:ro-1', 'readonly-inspector').spec)).kind, 'opened-pane')
  let splitRollbacks = 0
  const failingBase = makeSpec('job:ro-2', 'readonly-inspector')
  const failingSpec: CompanionTargetSpec = {
    ...failingBase.spec,
    prepareSplit: async () => ({
      payload: { kind: 'job', sessionId: 's1', jobId: 'ro-2' },
      rollback: () => { splitRollbacks += 1 },
    }),
  }
  assert.deepEqual(await splitFailHarness.controller.open(failingSpec), {
    kind: 'opened-fullscreen', reason: 'split-failed',
  })
  assert.equal(splitRollbacks, 1)
  assert.equal(failingBase.fullscreenCalls(), 1)

  const splitGate = deferred<PaneHandle>()
  const splitStarted = deferred<void>()
  const cancelHost = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    split: async () => {
      splitStarted.resolve()
      return await splitGate.promise
    },
  })
  const cancelHarness = createHarness({
    hosts: [cancelHost],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  let cancelRollbacks = 0
  const abort = new AbortController()
  const cancelSpec: CompanionTargetSpec = {
    ...makeSpec('job:split-cancel').spec,
    prepareSplit: async () => ({
      payload: { kind: 'job', sessionId: 's1', jobId: 'split-cancel' },
      rollback: () => { cancelRollbacks += 1 },
    }),
  }
  const cancelOpening = cancelHarness.controller.open(cancelSpec, { signal: abort.signal })
  await splitStarted.promise
  abort.abort()
  splitGate.resolve({ host: 'wezterm', paneId: 'wezterm-p1' })
  await assert.rejects(cancelOpening, error => isCancellation(error))
  assert.deepEqual(cancelHost.calls.close, [{ host: 'wezterm', paneId: 'wezterm-p1' }])
  assert.equal(cancelRollbacks, 1)
})

test('dispose during an in-flight split closes the returned handle and rolls back the prepared resource', async () => {
  for (const mode of ['in-place', 'regular'] as const) {
    const splitGate = deferred<PaneHandle>()
    const splitStarted = deferred<void>()
    let calls = 0
    const host = createFakeHost({
      id: mode === 'in-place' ? 'zellij' : 'wezterm',
      tier: mode === 'in-place' ? 'multiplexer' : 'terminal',
      ...(mode === 'in-place' ? {
        probeResult: probeFor('zellij', 'multiplexer', {
          supportsInPlaceReplace: true,
          supportsSizePercent: false,
          supportsSplitFromAnchor: false,
        }),
      } : {}),
      split: async () => {
        calls += 1
        if (mode === 'in-place' && calls === 1) return { host: 'zellij', paneId: 'terminal_anchor' }
        splitStarted.resolve()
        return await splitGate.promise
      },
    })
    const harness = createHarness({
      hosts: [host],
      doc: { companionOpenMode: 'split', companionHost: host.adapter.id },
    })
    if (mode === 'in-place') {
      assert.equal((await harness.controller.open(makeSpec('job:anchor', 'readonly-inspector').spec)).kind, 'opened-pane')
    }
    let rollbacks = 0
    const spec: CompanionTargetSpec = {
      ...makeSpec('job:disposed-split', mode === 'in-place' ? 'readonly-inspector' : 'interactive').spec,
      prepareSplit: async () => ({
        payload: { kind: 'job', sessionId: 's1', jobId: 'disposed' },
        rollback: () => { rollbacks += 1 },
      }),
    }
    const opening = harness.controller.open(spec)
    await splitStarted.promise
    harness.controller.dispose()
    const returnedHandle: PaneHandle = { host: host.adapter.id, paneId: `${mode}-returned` }
    splitGate.resolve(returnedHandle)
    await assert.rejects(opening, error => isCancellation(error))
    assert.ok(host.calls.close.some(handle => handle.paneId === returnedHandle.paneId),
      `${mode}: the handle returned after dispose is closed`)
    assert.equal(rollbacks, 1, `${mode}: the prepared resource rolls back`)
    assert.equal(spec.openFullscreen !== undefined, true)
  }
})

test('blocked gated router never runs prepareSplit but closePane still reaches the live controller', async () => {
  const host = createFakeHost({ id: 'wezterm', tier: 'terminal' })
  const harness = createHarness({
    hosts: [host],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  let blocked = false
  const router = createGatedCompanionRouter(() => harness.controller, () => blocked)
  await harness.controller.warmProbe('wezterm')
  let prepared = 0
  const channelId = 'a'.repeat(32)
  const payload = {
    kind: 'plugin-panel' as const,
    channelId,
    panelId: 'ext:acme/p',
    title: 'Panel',
    slotClass: 'readonly-inspector' as const,
  }
  const spec = makeSpec('plugin-panel:ext:acme/p:default', 'readonly-inspector', undefined, 'ext:acme/p', {
    payload,
    prepareSplit: async () => {
      prepared += 1
      return { payload, rollback: () => {} }
    },
  })
  blocked = true
  assert.equal(router.canSplitRight('ext:acme/p'), false)
  assert.deepEqual(await router.open(spec.spec), {
    kind: 'opened-fullscreen',
    reason: 'mode-fullscreen',
  })
  assert.equal(prepared, 0, 'a TSP-blocked router must never attempt prepareSplit')
  assert.equal(spec.fullscreenCalls(), 1)
  assert.equal(host.calls.split.length, 0)

  blocked = false
  assert.equal((await router.open(spec.spec)).kind, 'opened-pane')
  assert.equal(host.calls.split.length, 1)
  const paneId = host.calls.split[0] === undefined ? '' : 'wezterm-p1'
  blocked = true
  assert.ok(router.closePane !== undefined)
  await router.closePane!(spec.spec.targetKey)
  assert.equal(host.calls.close.length, 1)
  assert.equal(host.calls.close[0]?.paneId, paneId)
  await router.closePane!(spec.spec.targetKey)
  assert.equal(host.calls.close.length, 1, 'a missing tracked pane is a no-op')
})

test('closePane removes the tracked pane even when adapter.close rejects', async () => {
  const host = createFakeHost({
    id: 'wezterm',
    tier: 'terminal',
    close: async () => { throw new Error('close boom') },
  })
  const harness = createHarness({
    hosts: [host],
    doc: { companionOpenMode: 'split', companionHost: 'wezterm' },
  })
  const spec = makeSpec('job:close-pane')
  assert.equal((await harness.controller.open(spec.spec)).kind, 'opened-pane')
  await harness.controller.closePane(spec.spec.targetKey)
  assert.equal(host.calls.close.length, 1)
  assert.ok(harness.state.diagnostics.some(entry =>
    entry.level === 'warn' && entry.message.includes('close failed')))
  assert.equal((await harness.controller.open(spec.spec)).kind, 'opened-pane')
  assert.equal(host.calls.split.length, 2, 'the entry was deleted before adapter.close')
})
