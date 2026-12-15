/**
 * Host root runtime composition and compatibility-carrier contracts.
 *
 * Real Cordis Contexts and the real Typert registry are used; the Host facts
 * the business rows resolve (`agents`, `fileReferences`, `workingDirectory`)
 * are minimal structural stand-ins because this row's contract is composition,
 * not Agent/Session behavior (the real wire suites keep the business semantics).
 *
 * @module @xmoon76/dsh-pi-tui/pi-tui-host-runtime.test
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { Context, symbols } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as piTuiHostRuntime from '../../src/app/host/pi-tui-host-runtime.ts'
import * as piTuiHostRuntimeOwner from '../../src/app/host/pi-tui-host-runtime-owner.ts'
import { PI_TUI_HOST_READY_SERVICE } from '../../src/app/host/host-runtime-ready.ts'
import { PreferencesConfig as CanonicalPreferencesConfig } from '../../src/app/config/schema.ts'
import { PI_TUI_HOST_CONTRIBUTION } from '../../src/runtime/remote/pi-tui-remote-contribution.ts'
import { PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE } from '../../src/runtime/remote/pi-tui-native-contributions-contract.ts'
import type { PiTuiTerminalProgressFrame } from '../../src/runtime/remote/pi-tui-terminal-progress-contract.ts'

/** Cordis `FiberState.ACTIVE` (const enum: no runtime value). */
const FIBER_ACTIVE = 2

interface HostContextOptions {
  readonly typert?: boolean
  readonly agents?: boolean
  readonly fileReferences?: boolean
  readonly workingDirectory?: boolean
  readonly sessions?: boolean
  readonly sandboxPolicy?: boolean
  readonly sandbox?: boolean
  readonly subprocess?: boolean
  readonly workspaceRegistry?: boolean
  readonly skills?: boolean
  readonly agentPresets?: boolean
  readonly loader?: boolean
  readonly piTuiPreferences?: boolean
  readonly localShellSandbox?: 'bypass' | 'sandbox'
}

/** Build the minimal real Host prerequisite graph the runtime injects. */
async function hostContext(t: TestContext, options: HostContextOptions = {}): Promise<Context> {
  const ctx = new Context()
  t.onTestFinished(() => ctx.fiber.dispose())
  // The canonical profile preference authority the Host Runtime injects.
  if (options.piTuiPreferences !== false) {
    ctx.provide('piTuiPreferences', CanonicalPreferencesConfig({ localShellSandbox: options.localShellSandbox ?? 'bypass' } as never))
  }
  if (options.typert !== false) await ctx.plugin(TypertRegistry)
  if (options.agents !== false) ctx.provide('agents', { get: () => undefined, list: () => [] })
  if (options.fileReferences !== false) ctx.provide('fileReferences', { list: async () => [] })
  if (options.workingDirectory !== false) ctx.provide('workingDirectory', { get: () => process.cwd() })
  if (options.sessions !== false) ctx.provide('sessions', { get: () => undefined })
  if (options.sandboxPolicy !== false) ctx.provide('sandboxPolicy', {})
  if (options.sandbox !== false) ctx.provide('sandbox', {})
  if (options.subprocess !== false) ctx.provide('subprocess', {})
  // The official Host Skills standing authorities. This suite pins the
  // COMPOSITION, so a registry/lease shape that returns an empty complete
  // observation is enough; the real Host semantics live in
  // test/app/host/skills.test.ts and test/app/remote-skills-wire.test.ts.
  if (options.workspaceRegistry !== false) ctx.provide('workspaceRegistry', { get: () => undefined })
  if (options.skills !== false) {
    ctx.provide('skills', { snapshot: async () => ({ skills: [], complete: true }) })
  }
  if (options.agentPresets !== false) {
    ctx.provide('agentPresets', {
      acquireScope: async () => ({ key: {}, [Symbol.asyncDispose]: async () => {} }),
    })
  }
  // The Host's own Loader is the official Web frontend toggle's ONLY authority.
  // This suite pins composition, so an empty Loader view is enough; the real
  // `Entry.update` transitions live in `test/app/host/web-access.vitest.ts`.
  if (options.loader !== false) {
    ctx.provide('loader', { entries: () => [], await: async () => undefined })
  }
  return ctx
}

interface PrivateBindingLike {
  readonly serviceKey: string
  readonly namespace: string
}

function bindingOf(ctx: Context, serviceKey: string): PrivateBindingLike {
  const service = ctx.reflect.get(serviceKey) as { readonly typertRemote?: PrivateBindingLike } | undefined
  assert.ok(service?.typertRemote !== undefined, `${serviceKey} must expose a Typert binding`)
  return service.typertRemote
}

test('the root owner mounts its declared private contribution and releases all bindings and live watches', async t => {
  const ctx = await hostContext(t)
  const fiber = await ctx.plugin(piTuiHostRuntimeOwner)
  assert.equal(fiber.state, FIBER_ACTIVE)
  assert.ok(ctx.reflect.get(PI_TUI_HOST_READY_SERVICE) !== undefined)
  // The contribution is the actual wire contract, not a second test roster.
  // Check the registered descriptor AND the live service used for dispatch.
  for (const descriptor of PI_TUI_HOST_CONTRIBUTION.invocations) {
    const path = `${descriptor.namespace}/${descriptor.method}`
    assert.equal(ctx.typert.local.get(path)?.id, descriptor.id, path)
    assert.equal(bindingOf(ctx, descriptor.service).serviceKey, descriptor.service)
    assert.equal(bindingOf(ctx, descriptor.service).namespace, descriptor.namespace)
  }
  assert.equal(ctx.typert.local.get('piTuiPromptPresence/snapshotVoters'), undefined,
    'the Host voter roster is not a remotely callable query')

  const terminalProgress = ctx.reflect.get('piTuiTerminalProgress') as {
    watch(sessionId: string, signal: AbortSignal): AsyncGenerator<PiTuiTerminalProgressFrame>
  }
  const iterator = terminalProgress.watch('no-live-agent', new AbortController().signal)
  const opening = await iterator.next()
  assert.equal(opening.done, false)
  assert.equal(opening.value.kind, 'snapshot')
  const pending = iterator.next()
  await fiber.dispose()
  assert.equal((await pending).done, true, 'the live subscription ends with its owner')
  assert.equal(ctx.reflect.get(PI_TUI_HOST_READY_SERVICE), undefined)
  for (const descriptor of PI_TUI_HOST_CONTRIBUTION.invocations) {
    assert.equal(ctx.reflect.get(descriptor.service), undefined, descriptor.service)
    assert.equal(ctx.typert.local.get(`${descriptor.namespace}/${descriptor.method}`), undefined, descriptor.id)
  }
})

test('optional sandbox and Loader absence does not prevent Host readiness', async t => {
  const ctx = await hostContext(t, { sandboxPolicy: false, sandbox: false, loader: false })
  const fiber = await ctx.plugin(piTuiHostRuntimeOwner)
  assert.equal(fiber.state, FIBER_ACTIVE)
  assert.ok(ctx.reflect.get(PI_TUI_HOST_READY_SERVICE) !== undefined)
  assert.ok(ctx.typert.local.get('piTuiSessionPolicy/read') !== undefined)
  assert.ok(ctx.typert.local.get('piTuiSessionPolicy/setApproval') !== undefined)
  const webAccess = ctx.reflect.get('piTuiWebAccess') as { getStatus(): Promise<{ state: string; reason?: string }> }
  const status = await webAccess.getStatus()
  assert.equal(status.state, 'unavailable')
  assert.match(String(status.reason ?? ''), /Loader/u)
})

test('every required Host inject keeps the fiber from completing when missing', async t => {
  for (const missing of ['typert', 'agents', 'fileReferences', 'workingDirectory', 'sessions', 'subprocess', 'workspaceRegistry', 'skills', 'agentPresets'] as const) {
    const ctx = await hostContext(t, { [missing]: false })
    const fiber = ctx.plugin(piTuiHostRuntimeOwner)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.notEqual(fiber.state, FIBER_ACTIVE,
      `the runtime must not complete without "${missing}"`)
    assert.equal(ctx.reflect.get(PI_TUI_HOST_READY_SERVICE), undefined,
      `piTuiHostReady must not exist without "${missing}"`)
    await fiber.dispose()
    await ctx.fiber.dispose()
  }
})

test('missing canonical preferences rejects owner mount without publishing readiness', async t => {
  const ctx = await hostContext(t, { piTuiPreferences: false })
  await assert.rejects(
    Promise.resolve(ctx.plugin(piTuiHostRuntimeOwner)),
    /canonical "pi-tui-preferences" preferences are missing/u,
  )
  assert.equal(ctx.reflect.get(PI_TUI_HOST_READY_SERVICE), undefined)
  assert.equal(ctx.typert.local.get('piTuiFileReferences/list'), undefined)
})

test('replacing the canonical preferences provider keeps the root owner and private services alive', async t => {
  const ctx = await hostContext(t, { piTuiPreferences: false })
  const firstPrefsFiber = ctx.plugin(childCtx => {
    childCtx.provide('piTuiPreferences', CanonicalPreferencesConfig({
      localShellSandbox: 'bypass',
      responseStyle: 'concise',
    } as never))
  })
  await firstPrefsFiber

  const ownerFiber = await ctx[symbols.root].plugin(piTuiHostRuntimeOwner)
  const initialUid = ownerFiber.uid
  const initialRuntime = ctx[symbols.root].registry.get(piTuiHostRuntimeOwner)
  assert.ok(initialRuntime !== undefined)
  const initialFibers = [...initialRuntime.fibers]
  assert.equal(initialFibers.length, 1)
  assert.equal(initialFibers[0] === ownerFiber, true)
  const unwrap = (service: unknown): unknown =>
    (service as { readonly [symbols.original]?: unknown } | undefined)?.[symbols.original] ?? service
  const initialShellService = unwrap(ctx.reflect.get('piTuiHostUserShell'))
  const initialProgressService = unwrap(ctx.reflect.get('piTuiTerminalProgress'))

  let statusTransitions = 0
  ctx.on('internal/status', fiber => {
    if (fiber === ownerFiber) statusTransitions += 1
  })

  // Dispose old canonical provider and mount replacement provider.
  await firstPrefsFiber.dispose()
  assert.equal(ownerFiber.state, FIBER_ACTIVE, 'disposing canonical preferences must not tear down the root owner')
  assert.equal(ownerFiber.uid, initialUid)
  assert.equal(statusTransitions, 0)

  const secondPrefsFiber = ctx.plugin(childCtx => {
    childCtx.provide('piTuiPreferences', CanonicalPreferencesConfig({
      localShellSandbox: 'sandbox',
      responseStyle: 'explanatory',
    } as never))
  })
  await secondPrefsFiber

  assert.equal(ownerFiber.state, FIBER_ACTIVE)
  assert.equal(ownerFiber.uid, initialUid)
  assert.equal(statusTransitions, 0)
  assert.equal(unwrap(ctx.reflect.get('piTuiHostUserShell')) === initialShellService, true)
  assert.equal(unwrap(ctx.reflect.get('piTuiTerminalProgress')) === initialProgressService, true)
  const runtimeAfter = ctx[symbols.root].registry.get(piTuiHostRuntimeOwner)
  assert.ok(runtimeAfter !== undefined)
  const fibersAfter = [...runtimeAfter.fibers]
  assert.equal(fibersAfter.length, 1)
  assert.equal(fibersAfter[0] === ownerFiber, true)
  const livePrefs = ctx.reflect.get('piTuiPreferences') as {
    readonly localShellSandbox: { get(): string }
    readonly responseStyle: { get(): string }
  }
  assert.equal(livePrefs.localShellSandbox.get(), 'sandbox')
  assert.equal(livePrefs.responseStyle.get(), 'explanatory')
})

test('legacy config carrier mounts without private services, Typert contribution, or readiness marker', async t => {
  const ctx = await hostContext(t)
  const configured: Array<{ options: unknown; fiber: unknown }> = []
  ctx.provide('settings', {
    configure(options: unknown, fiber: unknown) {
      configured.push({ options, fiber })
      return () => {}
    },
  })
  const carrierFiber = await ctx.plugin(piTuiHostRuntime, { sessionId: '' } as never)
  assert.equal(carrierFiber.state, FIBER_ACTIVE)
  assert.equal(configured.length, 1)
  assert.deepEqual(configured[0]!.options, { auto: false })
  assert.equal(configured[0]!.fiber === carrierFiber, true)
  assert.equal(ctx.reflect.get(PI_TUI_HOST_READY_SERVICE), undefined)
  assert.equal(ctx.reflect.get('piTuiFileReferences'), undefined)
  assert.equal(ctx.reflect.get('piTuiTerminalProgress'), undefined)
  assert.equal(ctx.typert.local.get('piTuiFileReferences/list'), undefined)
})

test('a late child mount failure withdraws the preceding private services and contribution without publishing readiness', async t => {
  const ctx = await hostContext(t)
  // The last private child is refused by a pre-existing service owner. The
  // shared unwind must release all earlier live children and the contribution.
  const foreign = { preOwned: true }
  ctx.provide(PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE, foreign)
  const before = ctx.reflect.get(PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE)
  await assert.rejects(Promise.resolve(ctx.plugin(piTuiHostRuntimeOwner)), /has been registered|already registered/iu)
  assert.equal(ctx.reflect.get(PI_TUI_HOST_READY_SERVICE), undefined)
  assert.equal(ctx.reflect.get(PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE), before)
  for (const descriptor of PI_TUI_HOST_CONTRIBUTION.invocations) {
    if (descriptor.service !== PI_TUI_NATIVE_CONTRIBUTIONS_NAMESPACE) {
      assert.equal(ctx.reflect.get(descriptor.service), undefined, descriptor.service)
    }
    assert.equal(ctx.typert.local.get(`${descriptor.namespace}/${descriptor.method}`), undefined, descriptor.id)
  }
})

test('a second mount on the same Host is rejected; a separate Host owns its own contribution', async t => {
  const first = await hostContext(t)
  await first.plugin(piTuiHostRuntimeOwner)
  await assert.rejects(Promise.resolve(first.plugin(piTuiHostRuntimeOwner)), /already registered/iu,
    'the same Host must reject a duplicate package contribution')
  assert.ok(first.reflect.get(piTuiHostRuntime.PI_TUI_HOST_READY_SERVICE) !== undefined,
    'the rejection must not damage the live runtime')

  const second = await hostContext(t)
  await second.plugin(piTuiHostRuntimeOwner)
  assert.ok(second.reflect.get(piTuiHostRuntime.PI_TUI_HOST_READY_SERVICE) !== undefined)
  const firstService = first.reflect.get('piTuiFileReferences') as object
  const secondService = second.reflect.get('piTuiFileReferences') as object
  assert.notEqual(firstService, secondService, 'each Host must own a distinct service instance')

  await first.fiber.dispose()
  assert.ok(second.reflect.get(piTuiHostRuntime.PI_TUI_HOST_READY_SERVICE) !== undefined,
    'disposing one Host must not affect another')
  await second.fiber.dispose()
})
