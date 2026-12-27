/**
 * Contract tests for the private `piTuiFileReferences` Host service
 * (app/host/features/file-reference.ts), its transport-neutral Host
 * bridge (runtime/remote/pi-tui-file-reference-host-bridge.ts) and its
 * handwritten Typert descriptor
 * (runtime/remote/pi-tui-file-reference-contract.ts): ONE invocation
 * descriptor shared by the Host registration and the Client contribution, the
 * explicit registration/withdrawal lifetime, and the Host facts the method
 * resolves (Session→Agent, the official provider, the scoped Host scanner).
 *
 * @module @xmoon76/dsh-pi-tui/pi-tui-file-reference-host.test
 */

import assert from 'node:assert/strict'
import { test, onTestFinished } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import {
  PI_TUI_FILE_REFERENCES_LIST,
} from '../../src/runtime/remote/pi-tui-file-reference-contract.ts'
import {
  PI_TUI_HOST_CONTRIBUTION,
} from '../../src/runtime/remote/pi-tui-remote-contribution.ts'
import {
  PiTuiFileReferenceHostService,
  type FileReferencesServiceLike,
  type PiTuiFileReferenceHostDeps,
} from '../../src/app/host/features/file-reference.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

const abort = new AbortController().signal
/** The Host facts one service instance answers with, over a temp workspace. */
function hostDeps(
  life: TestLifecycle,
  files: Record<string, string>,
  options: {
    readonly officialItems?: readonly { path: string; kind: 'file' | 'directory' }[]
    readonly officialAbsent?: boolean
  } = {},
): PiTuiFileReferenceHostDeps & {
  readonly root: string
  readonly officialCalls: string[]
  readonly agentCalls: string[]
} {
  const root = life.tempDir('dsh-hfrh-')
  for (const [relative, content] of Object.entries(files)) {
    const path = join(root, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const officialCalls: string[] = []
  const agentCalls: string[] = []
  const official: FileReferencesServiceLike = {
    list: async (_agent, query) => {
      officialCalls.push(query)
      return options.officialItems ?? []
    },
  }
  return {
    root,
    officialCalls,
    agentCalls,
    agentFor: sessionId => {
      agentCalls.push(sessionId)
      return sessionId === 'session-live' ? { session: { header: { cwd: root } } } : undefined
    },
    official: () => options.officialAbsent === true ? undefined : official,
    fdPath: null,
  }
}

/** Mount a Host Context with the real Typert registry (the service's Host
 * prerequisite) and construct the private Host service over it. */
async function mountService(deps: PiTuiFileReferenceHostDeps): Promise<{
  readonly service: PiTuiFileReferenceHostService
  readonly ctx: Context
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  const service = new PiTuiFileReferenceHostService(ctx, deps)
  return { service, ctx }
}

test('the composition registers the endpoint in its OWN fiber and disposal withdraws it', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, {})
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry)
  // The built-in PiTui Host Runtime owns the package contribution; this
  // fixture reproduces its two independent fibers (contribution + service row).
  const contribution = ctx.inject(['typert'], contributionCtx => {
    contributionCtx.effect(
      () => contributionCtx.typert.register(PI_TUI_HOST_CONTRIBUTION),
      'pi-tui-private-remote-host-test',
    )
  })
  await contribution
  const registered = ctx.typert.local.get('piTuiFileReferences/list')
  assert.ok(registered)
  assert.ok(registered.parameters.every(parameter => parameter.codec.mode === 'strict'))
  assert.equal(registered.result.mode, 'strict')
  for (const retired of [
    'piTuiFileReferences/listWorkspace',
    'piTuiHostUserShell/completeWorkspace',
    'piTuiSkills/standing',
  ]) {
    assert.equal(ctx.typert.local.get(retired), undefined, `the retired descriptor "${retired}" must stay absent`)
  }
  const service = ctx.inject(PiTuiFileReferenceHostService.inject, pluginCtx => {
    new PiTuiFileReferenceHostService(pluginCtx, deps)
  })
  await service
  assert.equal(ctx.typert.local.get('piTuiFileReferences/list')?.id,
    '@xmoon76/dsh-pi-tui#piTuiFileReferences/list',
    'the strict descriptor is registered on the Host')
  await service.dispose()
  assert.equal(ctx.typert.local.get('piTuiFileReferences/list')?.id,
    '@xmoon76/dsh-pi-tui#piTuiFileReferences/list',
    'disposing the service row alone leaves the package contribution registered')
  await contribution.dispose()
  assert.equal(ctx.typert.local.get('piTuiFileReferences/list'), undefined,
    'unloading the composition withdraws the endpoint with its fiber')
  await ctx.fiber.dispose()
})

test('the Host service delegates a BARE query to the official provider and answers its order verbatim', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const items = [{ path: 'host/only.ts', kind: 'file' as const }]
  const deps = hostDeps(life, { 'src/utility.ts': 'x' }, { officialItems: items })
  const { service, ctx } = await mountService(deps)
  assert.deepEqual(await service.list('session-live', 'uti', abort), { kind: 'ok', items })
  assert.deepEqual(deps.officialCalls, ['uti'], 'the official provider owns the bare route')
  // An unresolvable Session is unavailable — the official provider is never asked.
  const missing = await service.list('no-such-session', 'uti', abort)
  assert.equal(missing.kind, 'unavailable')
  assert.deepEqual(deps.officialCalls, ['uti'])
  await ctx.fiber.dispose()
})

test('the Host service reports an unmounted official provider as unavailable for a bare query', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, {}, { officialAbsent: true })
  const { service, ctx } = await mountService(deps)
  const result = await service.list('session-live', 'foo', abort)
  assert.equal(result.kind, 'unavailable')
  await ctx.fiber.dispose()
})

test('the Host service cancellation rejects before any Host fact is read', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const deps = hostDeps(life, {})
  const { service, ctx } = await mountService(deps)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(service.list('session-live', 'foo', controller.signal), /aborted/u)
  assert.deepEqual(deps.officialCalls, [])
  await ctx.fiber.dispose()
})

test('the list wire codec rejects malformed results at the boundary', () => {
  assert.equal(PI_TUI_FILE_REFERENCES_LIST.result.mode, 'strict')
  const decode = PI_TUI_FILE_REFERENCES_LIST.result.create().parse as (value: unknown) => unknown
  assert.throws(() => decode({ kind: 'ok', items: [{ path: 1 }] }), /candidate/u)
  assert.throws(() => decode({ kind: 'unavailable' }), /reason/u)
  assert.throws(() => decode({ kind: 'ok', items: 'nope' }), /ok\(items\)/u)
})
