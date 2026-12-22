/**
 * Mouse PR4: the `/tasks` UI entry the TSP first-party Tasks status segment
 * calls.
 *
 * The entry must be the SAME function the registered command (and its
 * `/subagents` alias) runs — one Session admission, one Task Runtime opener.
 * The behaviour is exercised through the REAL registration pass with only the
 * unrelated runner members stubbed.
 *
 * @module @xmoon76/dsh-pi-tui/app/tern-tsp-tasks-ui-entry.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { unavailableSessionAutoResumePort } from '../support/session-auto-resume-fake.ts'

interface Assembly {
  readonly installed: ReturnType<typeof registerTuiCommands>
  /** The registration specs the CLIENT registry really received. */
  readonly clientDefinitions: ReadonlyArray<{ readonly name: string; readonly handler?: unknown }>
  readonly admissions: number[]
  readonly browsers: number[]
}

/** Run the production registration pass. */
function assemble(): Assembly {
  const ctx = new Context()
  const admissions: number[] = []
  const browsers: number[] = []
  const clientDefinitions: Array<{ readonly name: string; readonly handler?: unknown }> = []
  const clientCommands = createClientCommandRegistry(parseCommand)
  const registerClient = clientCommands.register.bind(clientCommands)
  const runnerBase: Record<string, unknown> = {
    ctx,
    // A TSP-shaped composition: no PiTui app owns a terminal here.
    app: undefined,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    signal: new AbortController().signal,
    cwd: '/ws',
    sessionCwd: () => '/ws',
    sessionAutoResume: unavailableSessionAutoResumePort(),
    clientCommands: {
      register: (definition: { name: string; handler?: unknown }) => {
        clientDefinitions.push(definition)
        return registerClient(definition as never)
      },
      claimsLine: (parsed: unknown) => clientCommands.claimsLine(parsed as never),
      list: () => clientCommands.list(),
      get: (name: string) => clientCommands.get(name),
      execute: (request: never) => clientCommands.execute(request),
    },
    requireLiveSessionScope: async () => { admissions.push(1) },
    openTasksBrowser: () => { browsers.push(1) },
  }
  const runner = new Proxy(runnerBase, {
    get: (target, property) => property in target ? target[property as string] : () => undefined,
  }) as unknown as TuiCommandRunner
  const installed = registerTuiCommands(runner)
  return { installed, clientDefinitions, admissions, browsers }
}

test('Tasks UI, command and alias each dispatch their registered handler once', async () => {
  const { installed, clientDefinitions, admissions, browsers } = assemble()
  const entry = installed.openTasksBrowserUi
  assert.equal(typeof entry, 'function', 'a clean registration installs the UI entry')

  const tasks = clientDefinitions.find(definition => definition.name === 'tasks')
  const subagents = clientDefinitions.find(definition => definition.name === 'subagents')
  assert.ok(tasks?.handler !== undefined, 'the /tasks command registered')
  assert.ok(subagents?.handler !== undefined, 'the /subagents alias registered')
  for (const [index, handler] of [entry, tasks!.handler, subagents!.handler].entries()) {
    assert.deepEqual(await (handler as typeof entry)!(), { kind: 'success' })
    assert.equal(admissions.length, index + 1, 'each entry admits the Session once')
    assert.equal(browsers.length, index + 1, 'each entry reaches the Task Runtime once')
  }
})

test('concurrent UI intents are admitted independently by the command owner', async () => {
  const { installed, admissions, browsers } = assemble()
  const entry = installed.openTasksBrowserUi!
  await Promise.all([entry(), entry()])
  assert.equal(admissions.length, 2, 'two invocations are two Sessions admissions (the command owns them)')
  assert.equal(browsers.length, 2, 'and two opener calls — the entry itself never suppresses one')
})
