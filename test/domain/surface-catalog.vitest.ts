/**
 * Headless unit tests for the surface catalog collector: command scope and
 * shadow derivation, the human-invocation policy filter, provider isolation,
 * cancellation propagation, stable sorting, and full detachment (frozen
 * copies, no borrowed references).
 * @module @xmoon76/dsh-pi-tui/surface-catalog.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SkillSummary, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import {
  readSurfaceCatalog,
  type SurfaceCatalogContext,
} from '../../src/runtime/direct/surface-catalog.ts'

type TestCommandDescriptor = {
  readonly definitionId?: string
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint: string; readonly attachments?: boolean }
}

/** A minimal fake agent with a header cwd. */
function fakeAgent(cwd = '/ws'): Agent {
  return { session: { id: 'session-a', header: { cwd }, events: [] } } as unknown as Agent
}

/** A scripted commands service. */
/** A scripted skills service. */
function fakeSkills(list: (options: SkillViewOptions) => Promise<readonly SkillSummary[]>): { list: typeof list } {
  return { list }
}

/** Build a context surface from scripted services. */
function contextOf(options: {
  commands?: { list: (agent: Agent) => readonly TestCommandDescriptor[] }
  skills?: {
    list?: (options: SkillViewOptions) => Promise<readonly SkillSummary[]>
    snapshot?: (options: SkillViewOptions) => Promise<{ skills: readonly SkillSummary[]; complete: boolean }>
  }
  agentPresets?: { serviceFor: (agent: { ctx: unknown }, name: 'skills') => unknown }
  /** The official `workingDirectory` owner's read (S2/PR-B). Omitted = a
   *  composition without the row, whose scope read stays the header cwd. */
  effectiveCwd?: string
}): SurfaceCatalogContext {
  return {
    get: ((name: string) => {
      if (name === 'commands') return options.commands as never
      if (name === 'skills') return options.skills as never
      if (name === 'workingDirectory') {
        return options.effectiveCwd === undefined ? undefined : { get: () => options.effectiveCwd }
      }
      return options.agentPresets as never
    }) as SurfaceCatalogContext['get'],
  }
}

/** A catalog entry helper. */
function skill(name: string, invocation: { modelInvocable: boolean; userInvocable: boolean }): SkillSummary {
  return { name, description: `desc-${name}`, invocation, source: 'bundled', provider: 'test' }
}

function command(
  name: string,
  description = `desc-${name}`,
  input?: { hint: string; attachments?: boolean },
  definitionId?: string,
): TestCommandDescriptor {
  return {
    ...(definitionId === undefined
      ? {}
      : { definitionId }),
    name,
    description,
    ...input === undefined ? {} : { input },
  }
}

test('effective commands are detached, sorted, and scoped overrides follow definition and input authority', async () => {
  const global = [
    command('alpha'),
    command('shared', 'global-desc'),
    command('same', 'd', undefined, 'definition-global'),
    command('attach', 'Attach', { hint: 'file' }),
  ]
  const effective = [
    command('zeta'),
    command('alpha'),
    command('shared', 'scoped-desc'),
    command('same', 'd', undefined, 'definition-scoped'),
    command('attach', 'Attach', { hint: 'file', attachments: true }),
  ]
  const seen: unknown[] = []
  const agent = fakeAgent()
  const ctx = contextOf({ commands: { list: key => {
    seen.push(key)
    return key === undefined ? global : effective
  } } })
  const snapshot = await readSurfaceCatalog(agent, new AbortController().signal, ctx)
  assert.deepEqual(seen, [undefined, agent])
  assert.deepEqual(snapshot.commands.map(item => item.name), ['alpha', 'attach', 'same', 'shared', 'zeta'])
  assert.deepEqual(snapshot.scopedCommands.map(item => item.name), ['attach', 'same', 'shared', 'zeta'])
  assert.equal(snapshot.commands.find(item => item.name === 'shared')?.description, 'scoped-desc')
  assert.equal(snapshot.scopedCommands.find(item => item.name === 'same')?.definitionId, 'definition-scoped')
  const attached = snapshot.scopedCommands.find(item => item.name === 'attach')!
  assert.deepEqual(attached.input, { hint: 'file', attachments: true })
  assert.ok(Object.isFrozen(attached.input))
  assert.deepEqual(snapshot.issues, [])
})

test('a missing commands service is a successful empty result, not an issue', async () => {
  const ctx = contextOf({ skills: { list: async () => [] } })
  const snapshot = await readSurfaceCatalog(fakeAgent(), new AbortController().signal, ctx)
  assert.deepEqual(snapshot.commands, [])
  assert.deepEqual(snapshot.scopedCommands, [])
  assert.deepEqual(snapshot.issues, [])
})

test('the human skill catalog applies the official user-invocation policy', async () => {
  const ctx = contextOf({
    commands: { list: () => [] },
    skills: {
      list: async () => [
        skill('both', { modelInvocable: true, userInvocable: true }),
        skill('user-only', { modelInvocable: false, userInvocable: true }),
        skill('model-only', { modelInvocable: true, userInvocable: false }),
        skill('neither', { modelInvocable: false, userInvocable: false }),
      ],
    },
  })
  const snapshot = await readSurfaceCatalog(fakeAgent(), new AbortController().signal, ctx)
  assert.deepEqual(snapshot.skills.map(item => item.name), ['both', 'user-only'])
  assert.deepEqual(snapshot.skills.map(item => item.modelInvocable), [true, false])
  assert.deepEqual(snapshot.issues, [])
})

test('the live skill read uses the exact Agent and signal; official working directory wins over the header', async () => {
  const agent = fakeAgent('/ws/original')
  const signal = new AbortController().signal
  for (const effectiveCwd of [undefined, '/ws/moved']) {
    let options: SkillViewOptions | undefined
    const ctx = contextOf({
      effectiveCwd,
      skills: { list: async opts => { options = opts; return [] } },
    })
    await readSurfaceCatalog(agent, signal, ctx)
    assert.equal(options?.cwd, effectiveCwd ?? '/ws/original')
    assert.equal(options?.scope, agent)
    assert.equal(options?.signal, signal)
  }
})

test('an agentPresets scoped skill service wins over the host registry (apiproxy parity)', async () => {
  const scoped = fakeSkills(async () => [skill('scoped-skill', { modelInvocable: true, userInvocable: true })])
  const host = fakeSkills(async () => [skill('host-skill', { modelInvocable: true, userInvocable: true })])
  let resolvedFor: unknown
  const ctx = contextOf({
    agentPresets: {
      serviceFor: (agent, name) => {
        resolvedFor = agent
        assert.equal(name, 'skills')
        return scoped as never
      },
    },
    skills: host as never,
  })
  const agent = fakeAgent()
  const snapshot = await readSurfaceCatalog(agent, new AbortController().signal, ctx)
  assert.deepEqual(snapshot.skills.map(item => item.name), ['scoped-skill'])
  assert.equal(resolvedFor, agent, 'serviceFor must receive the agent object')
})

test('an ordinary skills failure empties skills with a detached issue while commands still land', async () => {
  const ctx = contextOf({
    commands: { list: () => [command('alpha')] },
    skills: {
      list: async () => { throw new Error('skills down') },
    },
  })
  const snapshot = await readSurfaceCatalog(fakeAgent(), new AbortController().signal, ctx)
  assert.deepEqual(snapshot.commands.map(item => item.name), ['alpha'])
  assert.deepEqual(snapshot.skills, [])
  assert.equal(snapshot.issues.length, 1)
  assert.equal(snapshot.issues[0]?.provider, 'skills')
  assert.equal(snapshot.issues[0]?.message, 'skills down')
})

test('an ordinary commands failure empties commands with a detached issue while skills still land', async () => {
  const ctx = contextOf({
    commands: {
      list: () => { throw new Error('commands down') },
    },
    skills: {
      list: async () => [skill('ok', { modelInvocable: true, userInvocable: true })],
    },
  })
  const snapshot = await readSurfaceCatalog(fakeAgent(), new AbortController().signal, ctx)
  assert.deepEqual(snapshot.commands, [])
  assert.deepEqual(snapshot.scopedCommands, [])
  assert.deepEqual(snapshot.skills.map(item => item.name), ['ok'])
  assert.equal(snapshot.issues[0]?.provider, 'commands')
})

test('an incomplete LIVE observation carries a detached skills issue (never authoritative)', async () => {
  const ctx = contextOf({
    commands: { list: () => [] },
    skills: {
      snapshot: async () => ({
        complete: false,
        skills: [skill('partial', { modelInvocable: true, userInvocable: true })],
      }),
    },
  })
  const snapshot = await readSurfaceCatalog(fakeAgent(), new AbortController().signal, ctx)
  assert.deepEqual(snapshot.skills.map(item => item.name), ['partial'])
  assert.equal(snapshot.issues.length, 1)
  assert.equal(snapshot.issues[0]?.provider, 'skills')
  assert.match(snapshot.issues[0]?.message ?? '', /incomplete skill observation/)
})

test('cancellation propagates out of the whole read, never degrading into an issue', async () => {
  const controller = new AbortController()
  const ctx = contextOf({
    commands: { list: () => [command('alpha')] },
    skills: {
      list: async () => { throw new Error('late skills failure') },
    },
  })
  controller.abort()
  await assert.rejects(readSurfaceCatalog(fakeAgent(), controller.signal, ctx), (error: unknown) => {
    assert.equal((error as Error).name, 'AbortError')
    return true
  })
})

test('a hostile thrown value is detached through safeErrorMessage, never rethrown raw', async () => {
  const hostile = { toString: () => { throw new Error('hostile') } } as never
  const ctx = contextOf({
    commands: { list: () => { throw hostile } },
  })
  const snapshot = await readSurfaceCatalog(fakeAgent(), new AbortController().signal, ctx)
  assert.equal(snapshot.issues.length, 1)
  assert.ok(snapshot.issues[0]?.message.length > 0, 'the issue must carry safe text, never the hostile value')
})

test('the snapshot is fully detached and frozen: later source mutation cannot leak in', async () => {
  const catalog = [
    skill('zzz', { modelInvocable: true, userInvocable: true }),
    skill('aaa', { modelInvocable: true, userInvocable: true }),
  ]
  const ctx = contextOf({
    commands: { list: () => [command('gamma'), command('beta')] },
    skills: { list: async () => catalog },
  })
  const snapshot = await readSurfaceCatalog(fakeAgent(), new AbortController().signal, ctx)
  assert.ok(Object.isFrozen(snapshot))
  assert.ok(Object.isFrozen(snapshot.commands) && Object.isFrozen(snapshot.scopedCommands))
  assert.ok(Object.isFrozen(snapshot.skills) && Object.isFrozen(snapshot.issues))
  for (const item of snapshot.commands) assert.ok(Object.isFrozen(item))
  for (const item of snapshot.skills) assert.ok(Object.isFrozen(item))
  // Mutate the source arrays after the read: the snapshot must not move.
  catalog[0] = skill('hijacked', { modelInvocable: true, userInvocable: true })
  catalog.reverse()
  ;(catalog[0] as { description: string }).description = 'mutated'
  assert.deepEqual(snapshot.skills.map(item => item.name), ['aaa', 'zzz'])
  assert.deepEqual(snapshot.commands.map(item => item.name), ['beta', 'gamma'])
  // The summaries carry no agent/service/provider references by construction:
  // every entry is a fresh { name, description[, input, modelInvocable] } object.
  for (const item of snapshot.skills) assert.deepEqual(Object.keys(item).sort(), ['description', 'modelInvocable', 'name'])
  for (const item of snapshot.commands) assert.deepEqual(Object.keys(item).sort(), ['description', 'name'])
})
