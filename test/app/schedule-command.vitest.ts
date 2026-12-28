/**
 * S5-PR4 L6 command surface: `/schedule` admission.
 *
 * The command is a sessionless local entry with NO argument grammar: a bare
 * `/schedule` leases the ONE workspace over the selected backend and performs no
 * Session/model/Host write by itself; `/schedule anything` is an explicit
 * parameter error; TSP keeps its generic unsupported-capability refusal because
 * `schedule` is not in the TSP-admitted builtin set.
 *
 * @module @xmoon76/dsh-pi-tui/schedule-command.vitest
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { registerScheduleCommand } from '../../src/tui/commands/schedule.ts'
import {
  HOST_COMMAND_CATALOG,
  LOCAL_COMMANDS,
  SESSIONLESS_COMMANDS,
} from '../../src/domain/command/policy.ts'
import { TSP_SUPPORTED_TUI_BUILTINS, tspBuiltinAvailability } from '../../src/app/command/tsp-capability.ts'
import { openScheduleWorkspace, prefillScheduleComposer } from '../../src/app/schedule/runtime.ts'
import { SCHEDULE_RECOMMENDATIONS } from '../../src/tui/schedule/recommendations.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import type { TuiCommandSpec } from '../../src/commands.ts'
import type {
  ScheduleCatalogEntry,
  ScheduleDeliveryHistoryRequest,
  ScheduleDeliveryHistoryResult,
  ScheduleEditRequest,
  ScheduleEditResult,
  ScheduleListRequest,
  ScheduleListResult,
  SchedulePort,
  ScheduleRunRequest,
  ScheduleRunResult,
  ScheduleViewRequest,
  ScheduleViewResult,
} from '../../src/runtime/schedule-port.ts'
import type { SessionReader } from '../../src/runtime/session-reader-port.ts'

/** Register the command over a recording registrar and return its spec. */
function register(open: () => import('@deepseek-ai/dsh-commands').CommandResult): TuiCommandSpec {
  let spec: TuiCommandSpec | undefined
  registerScheduleCommand({
    openScheduleWorkspace: open,
    registerTuiCommand: value => { spec = value },
  })
  assert.ok(spec !== undefined, 'the command registered no specification')
  return spec
}

function invocation(rawInput: string): Parameters<TuiCommandSpec['handler']>[0] {
  return {
    commandId: 'command-1' as never,
    agent: {} as never,
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  }
}

test('/schedule is sessionless, local, host-reserved and NOT TSP-admitted', () => {
  assert.equal(SESSIONLESS_COMMANDS.has('schedule'), true)
  assert.equal(LOCAL_COMMANDS.has('schedule'), true)
  assert.equal(HOST_COMMAND_CATALOG.has('schedule'), true, 'the catalog is derived from the two official sets')
  // `/tasks` keeps its own Job/Subagent semantics: `/schedule` is not its alias.
  assert.equal(LOCAL_COMMANDS.has('tasks'), true)
  assert.equal(TSP_SUPPORTED_TUI_BUILTINS.has('schedule'), false, 'TSP refuses /schedule through its generic capability gate')
  // The REAL TSP gate (not just the roster read): a sessionless `/schedule` line
  // is an admitted Client command that the TSP renderer cannot present, so it
  // lands on the generic unsupported verdict (draft restored, nothing executed).
  assert.deepEqual(
    tspBuiltinAvailability({ kind: 'client-command', source: 'tui' }, 'schedule', {}, ''),
    { kind: 'unsupported' },
  )
})

class ReadOnlyPort implements SchedulePort {
  readonly calls: string[] = []
  readonly listeners = new Set<() => void>()

  async catalog(): Promise<readonly ScheduleCatalogEntry[]> {
    this.calls.push('catalog')
    return []
  }
  async list(_request: ScheduleListRequest): Promise<ScheduleListResult> {
    this.calls.push('list')
    return { items: [], shown: 0, total: 0, limit: 100, offset: 0 }
  }
  async view(request: ScheduleViewRequest): Promise<ScheduleViewResult> {
    this.calls.push('view')
    return { id: request.id, code: 'schedule_not_found' }
  }
  async history(request: ScheduleDeliveryHistoryRequest): Promise<ScheduleDeliveryHistoryResult> {
    this.calls.push('history')
    return { id: request.id, code: 'schedule_not_found' }
  }
  async deliveryLimits(): Promise<{ readonly newSessionIntervalSeconds: number }> {
    this.calls.push('deliveryLimits')
    return { newSessionIntervalSeconds: 60 }
  }
  async create(): Promise<ScheduleCatalogEntry> {
    this.calls.push('create')
    throw new Error('a bare open must never create')
  }
  async edit(_request: ScheduleEditRequest): Promise<ScheduleEditResult> {
    this.calls.push('edit')
    throw new Error('a bare open must never edit')
  }
  async run(_request: ScheduleRunRequest): Promise<ScheduleRunResult> {
    this.calls.push('run')
    throw new Error('a bare open must never run')
  }
  async deleteInactive(): Promise<{ deleted: number }> {
    this.calls.push('deleteInactive')
    throw new Error('a bare open must never clear')
  }
  onChanged(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

const sessionReader: SessionReader = {
  list: async () => [],
  projectionBatch: async () => new Map(),
  searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } as const },
  blank: () => undefined,
  measureContext: () => undefined,
  turnOutline: () => undefined,
  sessionStatus: () => undefined,
}

test('bare /schedule mounts the loading workspace, reads the selected backend, and closes its subscription; arguments are refused', async () => {
  const port = new ReadOnlyPort()
  const terminal = new VirtualTerminal(100, 30)
  const app = new TuiApp(terminal, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  const owned: Promise<void>[] = []
  let opens = 0
  const mount = app.openScheduleWorkspace.bind(app)
  const observedMount = vi.spyOn(app, 'openScheduleWorkspace').mockImplementation(bindings => {
    opens += 1
    assert.equal(bindings.snapshot().status, 'loading')
    assert.deepEqual(port.calls, [], 'the workspace is leased before the first Host read')
    return mount(bindings)
  })
  try {
    const spec = register(() => openScheduleWorkspace({
      port,
      sessionReader,
      runOwned: (_label, task) => { owned.push(task()) },
      captureSessionSwitch: () => async () => ({ kind: 'failed', message: 'unused' }),
      app: () => app,
    }))
    assert.equal(spec.name, 'schedule')
    assert.equal(spec.aliases, undefined)
    const refused = await spec.handler(invocation(' build'))
    assert.equal(refused.kind, 'error')
    assert.match(refused.kind === 'error' ? refused.text : '', /does not take arguments/u)
    assert.equal(opens, 0)
    assert.deepEqual(port.calls, [])
    assert.deepEqual(await spec.handler(invocation('')), { kind: 'success' })
    while (owned.length > 0) await owned.shift()
    await terminal.waitForRender()
    assert.match(terminal.getViewport().join('\n'), /Schedule · Tasks/u)
    assert.deepEqual(port.calls, ['catalog', 'deliveryLimits'])
    assert.equal(port.listeners.size, 1)
    terminal.sendInput('\x1b')
    await terminal.waitForRender()
    assert.equal(port.listeners.size, 0)
    assert.doesNotMatch(terminal.getViewport().join('\n'), /Schedule · Tasks/u)
  } finally {
    observedMount.mockRestore()
    app.dispose()
  }
})

test('without a PiTui renderer the command answers a real error and leases nothing', () => {
  const port = new ReadOnlyPort()
  const result = openScheduleWorkspace({
    port,
    sessionReader,
    runOwned: () => {},
    captureSessionSwitch: () => async () => ({ kind: 'failed', message: 'unused' }),
    app: () => undefined,
  })
  assert.equal(result.kind, 'error')
  assert.match(result.kind === 'error' ? result.text : '', /Pi-TUI renderer only/u)
  assert.deepEqual(port.calls, [], 'no Host read happens without a surface')
})

test('prefillScheduleComposer preserves a non-empty draft and replaces a whitespace-only draft', () => {
  const terminal = new VirtualTerminal(80, 24)
  const app = new TuiApp(terminal, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  try {
    prefillScheduleComposer(app, 'Prompt one')
    assert.equal(app.getDraft(), 'Prompt one')
    app.setEditorText('   ')
    prefillScheduleComposer(app, 'Prompt two')
    assert.equal(app.getDraft(), 'Prompt two')
    app.setEditorText('existing draft')
    prefillScheduleComposer(app, 'Prompt three')
    assert.equal(app.getDraft(), 'existing draft\n\nPrompt three')
  } finally {
    app.dispose()
  }
})

test('using a template closes the Schedule lease before prefilling, and a retired callback writes nothing', async () => {
  const port = new ReadOnlyPort()
  const terminal = new VirtualTerminal(100, 30)
  const app = new TuiApp(terminal, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  const owned: Promise<void>[] = []
  const order: string[] = []
  let bindings: Parameters<typeof app.openScheduleWorkspace>[0] | undefined
  const mount = app.openScheduleWorkspace.bind(app)
  const observedMount = vi.spyOn(app, 'openScheduleWorkspace').mockImplementation(input => {
    bindings = input
    const handle = mount(input)
    return {
      ...handle,
      close: () => {
        handle.close()
        order.push('close')
      },
    }
  })
  app.setEditorText('Keep this draft')
  try {
    const result = openScheduleWorkspace({
      port,
      sessionReader,
      runOwned: (_label, task) => { owned.push(task()) },
      captureSessionSwitch: () => async () => ({ kind: 'failed', message: 'unused' }),
      app: () => app,
      prefillComposer: (prompt) => {
        order.push('prefill')
        prefillScheduleComposer(app, prompt)
      },
    })
    assert.deepEqual(result, { kind: 'success' })
    while (owned.length > 0) await owned.shift()
    await waitUntil('empty schedule templates are painted', () =>
      terminal.getViewport().join('\n').includes('Daily brief · Weekdays at 9:00'))
    terminal.sendInput('\r')
    await terminal.waitForRender()
    assert.deepEqual(order, ['close', 'prefill'], 'the workspace lease closes before the composer is prefilled')
    assert.equal(app.getDraft(), `Keep this draft\n\n${SCHEDULE_RECOMMENDATIONS[0]!.prompt}`)
    assert.equal(port.listeners.size, 0, 'the workspace subscription is disposed on close')
    assert.doesNotMatch(terminal.getViewport().join('\n'), /Schedule · Tasks/u)
    const draftAfterClose = app.getDraft()
    bindings?.onUseRecommendation?.('late template prompt')
    assert.equal(app.getDraft(), draftAfterClose, 'a callback invoked after the lease was disposed writes nothing')
    assert.deepEqual(order, ['close', 'prefill'])
  } finally {
    observedMount.mockRestore()
    app.dispose()
  }
})
