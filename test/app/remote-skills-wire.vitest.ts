/**
 * The private `piTuiSkills` L5 real-wire suite (M6-1 F6): the PRODUCTION Host
 * service (`app/host/features/skills.ts`), the PRODUCTION Client contribution
 * and the real in-process Typert carrier — no test-local endpoint and no fake
 * Gateway.
 *
 * ```text
 * real Host Workspace registry + official Skills registry
 *   -> PiTuiSkillsHostService.standing()/watchInvalidations()
 *   -> gateway wire (unary + stream, ONE package contribution)
 *   -> generated Client remote.piTuiSkills
 * ```
 *
 * FIXTURE MANIFEST
 *
 * PRODUCTION PREREQUISITES REPRODUCED
 * - the real rc.2 Host Context of `createRemoteApplicationHostFixture` with the
 *   real Workspace registry, the real Skill registry and the built-in PiTui
 *   Host Runtime (ONE contribution + services)
 * - `createRemoteHostRuntime(host.ctx)` adds only the official additive Host
 *   rows; `createRemoteClientRuntime({ carrier })` mounts the production Client
 *
 * TEST STAND-INS / SUBSTITUTIONS
 * - the workspace is created through the REAL official registry in the fixture
 *   work root (a real canonical Host path)
 * - the skills are registered through the official `skills.register()` runtime
 *   contribution (a real registry entry, no filesystem provider); the
 *   invalidation event is emitted on the real Host Context exactly as the
 *   filesystem provider's `invalidate()` dispatches it. The real
 *   filesystem-provider add/edit/delete → `skills/change` chain is the
 *   split-process `skills` suite (L6).
 *
 * DELIBERATELY ABSENT
 * - a second Host, a second contribution, a fake Gateway or a Client scan
 *
 * @module @xmoon76/dsh-pi-tui/remote-skills-wire.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { RemoteSkillCatalog } from '../../src/runtime/remote/skill-remote.ts'
import { DirectSkillCatalog } from '../../src/runtime/direct/catalog-direct.ts'
import { createRemoteClientRuntime, type RemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime, type RemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import {
  parsePiTuiSkillsInvalidationFrame,
} from '../../src/runtime/remote/pi-tui-skills-contract.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

interface SkillsWire {
  readonly host: Awaited<ReturnType<typeof createRemoteApplicationHostFixture>>
  readonly hostRuntime: RemoteHostRuntime
  readonly client: RemoteClientRuntime
  readonly hostService: { readonly activeSubscriptions: number }
  readonly workspaceId: string
  readonly dispose: () => Promise<void>
}

/** A real registered runtime skill on the Host registry. */
const WIRE_SKILL = 'wire-standing-skill'

async function mountSkillsWire(life: TestLifecycle, presetId: string): Promise<SkillsWire> {
  const host = await createRemoteApplicationHostFixture(life, presetId)
  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  const workspace = await host.ctx.workspaceRegistry.create(host.anchorDir)
  const workspaceId = String(workspace.id)
  const skills = (host.ctx as unknown as {
    skills: {
      register(skill: Record<string, unknown>): () => void
    }
  }).skills
  skills.register({
    name: WIRE_SKILL,
    description: 'A real Host registry skill',
    content: '# body that must never cross the wire',
    source: 'runtime',
    invocation: { userInvocable: true, modelInvocable: true },
  })
  const hostService = host.ctx.reflect.get('piTuiSkills') as SkillsWire['hostService']
  let disposed = false
  return {
    host,
    hostRuntime,
    client,
    hostService,
    workspaceId,
    dispose: async () => {
      if (disposed) return
      disposed = true
      await client.dispose()
      await hostRuntime.dispose()
      await host.dispose()
    },
  }
}

test('a real Host Workspace standing read returns only human skill metadata with a complete observation', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountSkillsWire(life, 'f6-wire-standing')
  try {
    const catalog = new RemoteSkillCatalog(wire.client.remote.skills, wire.client.remote.piTuiSkills, wire.client.connection.generation)
    const direct = new DirectSkillCatalog(wire.host.ctx, () => undefined)
    const read = await catalog.standing('f6-wire-standing', { kind: 'host-workspace', workspaceId: wire.workspaceId })
    const directRead = await direct.standing('f6-wire-standing', { kind: 'co-located-directory', cwd: wire.host.anchorDir })
    assert.deepEqual(read, directRead)
    assert.equal(read.catalog.complete, true)
    assert.deepEqual(wire.host.ctx.sessions.list(), [])
    const value = read.catalog
    const skill = value.skills.find(entry => entry.name === WIRE_SKILL)
    assert.deepEqual(skill, {
      name: WIRE_SKILL,
      description: 'A real Host registry skill',
      modelInvocable: true,
    }, 'only name/description/whenToUse/modelInvocable cross the wire')
    const serialized = JSON.stringify(value)
    assert.equal(serialized.includes('# body that must never cross the wire'), false)
    assert.equal(serialized.includes(wire.host.anchorDir), false, 'no Host path crosses the wire')
  } finally {
    await wire.dispose()
  }
})

test('an unknown Host WorkspaceId is refused over the wire instead of returning an empty catalog', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountSkillsWire(life, 'f6-wire-unknown')
  try {
    const catalog = new RemoteSkillCatalog(wire.client.remote.skills, wire.client.remote.piTuiSkills, wire.client.connection.generation)
    await assert.rejects(catalog.standing(undefined, { kind: 'host-workspace', workspaceId: 'ws-does-not-exist' }), /workspace is unavailable/)

  } finally {
    await wire.dispose()
  }
})

test('the Host startup invalidation frame and a Host skills/change both reach the Client stream', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const wire = await mountSkillsWire(life, 'f6-wire-watch')
  try {
    const controller = new AbortController()
    const handle = wire.client.remote.piTuiSkills.watchInvalidations(controller.signal)
    const iterator = handle[Symbol.asyncIterator]()
    try {
      const opening = await iterator.next()
      assert.equal(opening.done, false)
      assert.deepEqual(parsePiTuiSkillsInvalidationFrame(opening.value), { kind: 'invalidated' })
      await waitFor('the Host stream subscription', () => wire.hostService.activeSubscriptions === 1, 10_000)
      wire.host.ctx.emit('skills/change')
      const next = await iterator.next()
      assert.equal(next.done, false)
      assert.deepEqual(parsePiTuiSkillsInvalidationFrame(next.value), { kind: 'invalidated' })
      handle.dispose()
      await waitFor('the Host stream release', () => wire.hostService.activeSubscriptions === 0, 10_000)
      assert.equal((await iterator.next()).done, true)
      const replacement = wire.client.remote.piTuiSkills.watchInvalidations(new AbortController().signal)
      try {
        const reopened = await replacement[Symbol.asyncIterator]().next()
        assert.deepEqual(reopened.value, { kind: 'invalidated' })
        await waitFor('the replacement Host stream', () => wire.hostService.activeSubscriptions === 1, 10_000)
      } finally {
        replacement.dispose()
      }
      await waitFor('the replacement Host stream release', () => wire.hostService.activeSubscriptions === 0, 10_000)

    } finally {
      handle.dispose()
    }
  } finally {
    await wire.dispose()
  }
})
