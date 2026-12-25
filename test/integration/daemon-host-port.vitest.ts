/**
 * The daemon port policy over the REAL official Profile configuration plane.
 *
 * The production daemon-launcher management route runs against a disposable
 * official Loader/ConfigEditor/SettingsForms profile. It reads the same
 * bundle/profile/home/`--patch` stack as the real CLI and writes only through
 * the official ConfigEditor. The real packed Host/CLI process lifecycle is
 * proved separately in the split-process lane.
 *
 * @module @xmoon76/dsh-pi-tui/test/integration/daemon-host-port
 */

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { composeEntries, loadProfileDirectory, readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { apply as applyDaemonLauncher } from '../../src/app/remote-process/daemon-launcher.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  mountWebPreferencesSettingsPlane,
  writeWebPreferencesProfile,
} from '../support/web-preferences-plane.ts'

interface PortResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const PORT_COLD_START_NOTICE = 'dsh-pi-tui daemon: note: port policy applies on the next Host cold start; run daemon restart to apply to a running Host\n'

interface Scene {
  readonly root: string
  readonly ctx: Context
  readonly patchPath: string
  readonly homePatchPath: string
}

interface SceneSetup {
  readonly profilePatchText?: string
  readonly homePatchText?: string
  readonly overlayText?: string
}

async function createScene(t: TestContext, setup: SceneSetup = {}): Promise<Scene> {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('daemon-host-port-')
  const initial = writeWebPreferencesProfile(root, true, false, true)
  const homePatchPath = join(root, 'cordis.patch.yml')
  if (setup.profilePatchText !== undefined) writeFileSync(initial.patchPath, setup.profilePatchText)
  if (setup.homePatchText !== undefined) writeFileSync(homePatchPath, setup.homePatchText)
  const overlayPaths: string[] = []
  if (setup.overlayText !== undefined) {
    const overlayPath = join(root, 'temporary-overlay.patch.yml')
    writeFileSync(overlayPath, setup.overlayText)
    overlayPaths.push(overlayPath)
  }
  const ctx = new Context()
  await ctx.plugin(Loader)
  await mountWebPreferencesSettingsPlane(ctx, root, {
    includeWebserver: true,
    overlayPaths,
  })
  life.defer(async () => { await ctx.fiber.dispose() })
  return { root, ctx, patchPath: initial.patchPath, homePatchPath }
}

function profileContextOf(ctx: Context): Parameters<typeof readProfilePatches>[1] {
  return ctx.get('profileContext') as Parameters<typeof readProfilePatches>[1]
}

function rawPreferenceConfig(ctx: Context): Record<string, unknown> | undefined {
  const profile = loadProfileDirectory(
    'dsh',
    profileContextOf(ctx).dir,
    profileContextOf(ctx).installAnchor,
  )
  const entries = composeEntries([readProfilePatches('dsh', profileContextOf(ctx), profile)])
  const row = entries.find(entry => entry.id === 'pi-tui-web-preferences')
  return row?.config as Record<string, unknown> | undefined
}

/** Invoke the production daemon-launcher management route and capture its CLI result. */
async function runPort(
  ctx: Context,
  control: { readonly verb: 'port'; readonly port?: 'auto' | number } = { verb: 'port' },
): Promise<PortResult> {
  const stdout: string[] = []
  const stderr: string[] = []
  const originalStdout = process.stdout.write
  const originalStderr = process.stderr.write
  let settle!: (code: number) => void
  const exited = new Promise<number>(resolve => { settle = resolve })
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  const disposeStartup = ctx.provide('tuiDaemonStartup', {
    kind: 'control',
    control,
    markCoordinatorMounted: () => {},
  })
  const disposeExit = ctx.provide('appExit', (code: number) => { settle(code) })
  try {
    applyDaemonLauncher(ctx)
    const code = await exited
    return { code, stdout: stdout.join(''), stderr: stderr.join('') }
  } finally {
    await disposeStartup()
    await disposeExit()
    process.stdout.write = originalStdout as typeof process.stdout.write
    process.stderr.write = originalStderr as typeof process.stderr.write
  }
}

test('daemon port query resolves the real official raw stack without writing it', async t => {
  for (const [setup, expected] of [
    [{}, 'port=auto\n'],
    [{ profilePatchText: '- id: pi-tui-web-preferences\n  config:\n    port: 0\n' }, 'port=0\n'],
    [{ profilePatchText: '- id: pi-tui-web-preferences\n  config:\n    port: 8080\n' }, 'port=8080\n'],
    [{ homePatchText: '- id: pi-tui-web-preferences\n  config:\n    port: 9090\n' }, 'port=9090\n'],
    [
      { profilePatchText: '- id: pi-tui-web-preferences\n  config: !!js "({ autoStart: true, port: 8080 })"\n' },
      'port=auto\n',
    ],
    [
      { profilePatchText: '- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 0\n' },
      'port=overridden\nport-source=webserver\n',
    ],
    [
      { profilePatchText: '- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 8080\n' },
      'port=overridden\nport-source=webserver\n',
    ],
  ] as const) {
    const scene = await createScene(t, setup)
    const patchBefore = readFileSync(scene.patchPath)
    const homeExisted = setup.homePatchText !== undefined
    const homeBefore = homeExisted ? readFileSync(scene.homePatchPath) : undefined
    const result = await runPort(scene.ctx)
    assert.deepEqual(result, { code: 0, stdout: expected, stderr: '' })
    assert.equal(readFileSync(scene.patchPath).equals(patchBefore), true, 'query must not rewrite the profile patch')
    if (homeBefore !== undefined) {
      assert.equal(readFileSync(scene.homePatchPath).equals(homeBefore), true, 'query must not rewrite the home patch')
    }
  }
})

test('daemon port query reports explicit invalid and expression-valued port configs', async t => {
  for (const patchText of [
    '- id: pi-tui-web-preferences\n  config:\n    port: !!js "8080"\n',
    '- id: pi-tui-web-preferences\n  config:\n    port: 70000\n',
    '- id: pi-tui-web-preferences\n  config:\n    port: "8080"\n',
    '- id: pi-tui-web-preferences\n  config:\n    port: 1.5\n',
  ]) {
    const scene = await createScene(t, { profilePatchText: patchText })
    const before = readFileSync(scene.patchPath)
    const result = await runPort(scene.ctx)
    assert.equal(result.code, 4, `${patchText} must be a manager/config failure`)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^dsh-pi-tui daemon: MANAGER_OR_OS_FAILURE: /u)
    assert.match(result.stderr, /invalid pi-tui-web-preferences\.port/u)
    assert.doesNotMatch(result.stderr, /8080|70000|1\.5|__jsExpr/u, 'the raw config value must not be echoed')
    assert.equal(readFileSync(scene.patchPath).equals(before), true, 'a rejected query must not write')
  }
})

test('daemon port saves through the official ConfigEditor and a new Profile reads it back', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('daemon-host-port-save-')
  const initial = writeWebPreferencesProfile(root, true, false, true)
  const firstCtx = new Context()
  await firstCtx.plugin(Loader)
  await mountWebPreferencesSettingsPlane(firstCtx, root, { includeWebserver: true })
  let firstDisposed = false
  const disposeFirst = async (): Promise<void> => {
    if (firstDisposed) return
    firstDisposed = true
    await firstCtx.fiber.dispose()
  }
  life.defer(disposeFirst)

  assert.deepEqual(await runPort(firstCtx), { code: 0, stdout: 'port=auto\n', stderr: '' })
  assert.equal(readFileSync(initial.patchPath, 'utf8'), '[]\n', 'query left the empty profile patch alone')
  assert.deepEqual(
    await runPort(firstCtx, { verb: 'port', port: 8080 }),
    { code: 0, stdout: 'port=8080\n', stderr: PORT_COLD_START_NOTICE },
  )
  const saved = readProfilePatches('dsh', profileContextOf(firstCtx)).filter(
    row => row.id === 'pi-tui-web-preferences' && row.config !== undefined,
  )
  assert.equal(saved.length, 1)
  assert.deepEqual(saved[0]?.config, { port: 8080 })
  assert.equal((await runPort(firstCtx, { verb: 'port', port: 0 })).stdout, 'port=0\n')
  assert.deepEqual(rawPreferenceConfig(firstCtx), { port: 0 })
  assert.equal((await runPort(firstCtx, { verb: 'port', port: 'auto' })).stdout, 'port=auto\n')
  assert.deepEqual(rawPreferenceConfig(firstCtx), { port: 'auto' })

  // A NEW Profile Context over the same files reads the persisted next-start policy.
  await disposeFirst()
  const secondCtx = new Context()
  await secondCtx.plugin(Loader)
  await mountWebPreferencesSettingsPlane(secondCtx, root, { includeWebserver: true })
  life.defer(async () => { await secondCtx.fiber.dispose() })
  assert.deepEqual(await runPort(secondCtx, { verb: 'port', port: 43210 }), {
    code: 0, stdout: 'port=43210\n', stderr: PORT_COLD_START_NOTICE,
  })
  await secondCtx.fiber.dispose()
  const thirdCtx = new Context()
  await thirdCtx.plugin(Loader)
  await mountWebPreferencesSettingsPlane(thirdCtx, root, { includeWebserver: true })
  life.defer(async () => { await thirdCtx.fiber.dispose() })
  assert.deepEqual(await runPort(thirdCtx), { code: 0, stdout: 'port=43210\n', stderr: '' })
  assert.deepEqual(rawPreferenceConfig(thirdCtx), { port: 43210 })
})

test('daemon port preserves autoStart and field-level JavaScript expressions while changing only port', async t => {
  const scene = await createScene(t, {
    profilePatchText: '- id: pi-tui-web-preferences\n  config:\n    autoStart: !!js "true"\n',
  })
  assert.deepEqual(
    await runPort(scene.ctx, { verb: 'port', port: 8080 }),
    { code: 0, stdout: 'port=8080\n', stderr: PORT_COLD_START_NOTICE },
  )
  assert.deepEqual(rawPreferenceConfig(scene.ctx), {
    autoStart: { __jsExpr: 'true' },
    port: 8080,
  })
  const settings = (scene.ctx as unknown as {
    settings: { describe(): readonly { ns: string; value?: Record<string, unknown> }[] }
  }).settings.describe().find(entry => entry.ns === 'pi-tui-web-preferences')
  assert.deepEqual(settings?.value, {
    autoStart: true,
    port: 8080,
    bindHost: '127.0.0.1',
    publicUrl: '',
    trustedHosts: [],
  })
})

test('daemon port refuses a legacy whole-row JavaScript config without rewriting the profile patch', async t => {
  const scene = await createScene(t, {
    profilePatchText: '- id: pi-tui-web-preferences\n  config: !!js "({ autoStart: true })"\n',
  })
  const before = readFileSync(scene.patchPath)
  const result = await runPort(scene.ctx, { verb: 'port', port: 8080 })
  assert.equal(result.code, 4)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /pi-tui-web-preferences config is a JavaScript expression/u)
  assert.equal(readFileSync(scene.patchPath).equals(before), true)
})

test('shared home patch overrides reject port writes with zero bytes changed', async t => {
  for (const [setup, expectedReason] of [
    [
      {
        profilePatchText: '- id: pi-tui-web-preferences\n  config:\n    port: 1234\n',
        homePatchText: '- id: pi-tui-web-preferences\n  config:\n    port: 9090\n',
      },
      /shared home patch overrides pi-tui-web-preferences\.config/u,
    ],
    [
      { homePatchText: '- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 9090\n' },
      /shared home patch overrides the advanced webserver configuration/u,
    ],
  ] as const) {
    const scene = await createScene(t, setup)
    const profileBefore = readFileSync(scene.patchPath)
    const homeBefore = readFileSync(scene.homePatchPath)
    const result = await runPort(scene.ctx, { verb: 'port', port: 8080 })
    assert.equal(result.code, 4)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, expectedReason)
    assert.equal(readFileSync(scene.patchPath).equals(profileBefore), true, 'profile patch must stay byte-identical')
    assert.equal(readFileSync(scene.homePatchPath).equals(homeBefore), true, 'shared home patch must stay byte-identical')
  }
})

test('temporary --patch overlays reject port writes including equal values with zero bytes changed', async t => {
  for (const [overlayText, expectedReason] of [
    [
      '- id: pi-tui-web-preferences\n  config:\n    port: 8080\n',
      /temporary --patch overlay overrides pi-tui-web-preferences\.config/u,
    ],
    [
      '- id: pi-tui-web-preferences\n  config:\n    autoStart: false\n',
      /temporary --patch overlay overrides pi-tui-web-preferences\.config/u,
    ],
    [
      '- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 0\n',
      /temporary --patch overlay overrides the advanced webserver configuration/u,
    ],
  ] as const) {
    const scene = await createScene(t, { overlayText })
    const profileBefore = readFileSync(scene.patchPath)
    const overlayPath = join(scene.root, 'temporary-overlay.patch.yml')
    const overlayBefore = readFileSync(overlayPath)
    const query = await runPort(scene.ctx)
    assert.deepEqual(query, { code: 0, stdout: 'port=auto\n', stderr: '' },
      'the temporary CLI overlay is not next-cold-start policy for a query')
    const result = await runPort(scene.ctx, { verb: 'port', port: 8080 })
    assert.equal(result.code, 4)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, expectedReason)
    assert.equal(readFileSync(scene.patchPath).equals(profileBefore), true, 'profile patch must stay byte-identical')
    assert.equal(readFileSync(overlayPath).equals(overlayBefore), true, 'overlay must stay byte-identical')
  }
})

test('an advanced webserver override rejects saves and explains the advanced configuration', async t => {
  const scene = await createScene(t, {
    profilePatchText: '- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 0\n',
  })
  const before = readFileSync(scene.patchPath)
  const result = await runPort(scene.ctx, { verb: 'port', port: 8080 })
  assert.equal(result.code, 4)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /profile patch overrides the advanced webserver configuration/u)
  assert.equal(readFileSync(scene.patchPath).equals(before), true)
})

test('daemon port separates a rejected write from a settled write whose policy is unconfirmed', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const anchor = join(process.cwd(), 'package.json')
  for (const [label, scenario] of [
    ['pre-write refusal', {
      callChange: false, writeBeforeThrow: false, throwAfter: true,
      code: 4, classification: 'MANAGER_OR_OS_FAILURE', persisted: false, initialPatch: undefined,
    }],
    ['idempotent pre-write refusal', {
      callChange: true, writeBeforeThrow: false, throwAfter: true,
      code: 4, classification: 'MANAGER_OR_OS_FAILURE', persisted: false,
      initialPatch: '- id: pi-tui-web-preferences\n  config:\n    port: 8080\n',
    }],
    ['settled without persistence', {
      callChange: true, writeBeforeThrow: false, throwAfter: false,
      code: 5, classification: 'TRANSITION_UNCERTAIN', persisted: false, initialPatch: undefined,
    }],
    ['editor rejection after persistence', {
      callChange: true, writeBeforeThrow: true, throwAfter: true,
      code: 5, classification: 'TRANSITION_UNCERTAIN', persisted: true, initialPatch: undefined,
    }],
  ] as const) {
    const root = life.tempDir('daemon-host-port-outcome-')
    const files = writeWebPreferencesProfile(root, true, false, true)
    if (scenario.initialPatch !== undefined) writeFileSync(files.patchPath, scenario.initialPatch)
    const ctx = new Context()
    ctx.provide('profileContext', {
      name: 'web-preferences-profile',
      dir: files.profileDir,
      patchPath: files.patchPath,
      installAnchor: anchor,
      cwd: root,
      home: root,
      startedBundles: ['web-preferences-fixture-bundle'],
      overlayPaths: [],
      telemetryDisabledEnv: undefined,
    } as never)
    ctx.provide('configEditor', {
      entries: () => [{ options: { id: 'pi-tui-web-preferences', name: '@xmoon76/dsh-pi-tui/web-preferences' } }],
      edit: async (
        _entry: unknown,
        change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
      ) => {
        if (scenario.callChange) change({}, {})
        if (scenario.writeBeforeThrow) {
          writeFileSync(files.patchPath, '- id: pi-tui-web-preferences\n  config:\n    port: 8080\n')
        }
        if (scenario.throwAfter) throw new Error('official writer refused at /private/secret')
      },
    } as never)
    const before = readFileSync(files.patchPath)
    const result = await runPort(ctx, { verb: 'port', port: 8080 })
    assert.equal(result.code, scenario.code, label)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, new RegExp(`^dsh-pi-tui daemon: ${scenario.classification}: `, 'u'), label)
    assert.doesNotMatch(result.stderr, /private|secret/u, 'raw editor error text and paths are never surfaced')
    if (scenario.persisted) assert.match(readFileSync(files.patchPath, 'utf8'), /port: 8080/u, label)
    else assert.equal(readFileSync(files.patchPath).equals(before), true, label)
  }
})
