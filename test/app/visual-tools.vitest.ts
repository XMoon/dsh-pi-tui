/**
 * The Host visual tool definitions and their profile-wide switch.
 *
 * The registry contract under test: all three names — the two generators and
 * `present_visual` — are globally visible while the `enabled` reference is On,
 * the output carries NO `presentationMeta` (the revised D0 contract), argument
 * validation fails closed, a same-name definition is never shadowed, and the
 * volatile switch owns ONE atomic group lifecycle (no half-enabled registry, no
 * duplicate, no leaked handle).
 * @module @xmoon76/dsh-pi-tui/visual-tools.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import ToolRuntime, { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { apply as applyVisualTools, Config } from '../../src/app/host/visual-tools.ts'
import {
  CHART_TOOL_NAME,
  PRESENT_VISUAL_TOOL_NAME,
  SVG_TOOL_NAME,
} from '../../src/domain/visual/tools.ts'
import {
  VISUAL_TOOLS_STATUS_SERVICE,
  type VisualToolsRuntimeStatus,
} from '../../src/domain/visual/runtime-status.ts'
import { svgDigest } from '../../src/domain/visual/svg.ts'
import { chartContentBlocks, chartFactFromArgs, type ChartArgs } from '../../src/domain/visual/chart.ts'
import { visualReference } from '../../src/domain/visual/reference.ts'

const SVG_SOURCE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32">'
  + '<rect width="64" height="32" fill="#3b82f6"/></svg>'

/** The turn-boundary stand-in value: this suite never runs a model turn, so the
 *  projected reference is never injected and the official reader answers
 *  "no boundary" (the real `AgentRegistry.turnBoundaryOf` never returns
 *  `undefined`; it returns the projection's initial state). */
const NO_BOUNDARY = {
  openTurnStartSeq: null,
  lastStepStartSeq: null,
  lastStepBoundary: null,
  lastTurn: 0,
}

function mountRegistry(): Context {
  const ctx = new Context()
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('systemPrompt', {
    tools: () => {},
    section: () => () => {},
  })
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('agents', {
    get: () => undefined,
    turnBoundaryOf: () => NO_BOUNDARY,
  })
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('sessionQuery', {
    observeSession: async () => { throw new Error('this suite never observes a Session') },
  })
  new ToolRuntime(ctx)
  // Test-owned registry: the official native executor supplies the batch
  // settlement the production Base row would provide.
  ctx.tools.setRoot(new NativeToolRegistry())
  return ctx
}

/** The visual-tools row over a controllable `.volatile()` value: the test
 *  changes the value and dispatches the Loader's commit event exactly like the
 *  real Loader does (commit FIRST, then notify this fiber). */
function mountVisualTools(enabled = true): {
  readonly ctx: Context
  readonly applied: () => boolean
  setEnabled(next: boolean): void
} {
  const ctx = mountRegistry()
  let value = enabled
  applyVisualTools(ctx, { enabled: { get: () => value } } as never)
  return {
    ctx,
    applied: () => (ctx.get(VISUAL_TOOLS_STATUS_SERVICE) as VisualToolsRuntimeStatus).applied(),
    setEnabled(next: boolean): void {
      value = next
      ctx.emit('loader/volatile-update', [['enabled']])
    },
  }
}

function chartArgs(): ChartArgs {
  return {
    kind: 'bars',
    title: 'Request latency',
    unit: 'ms',
    series: [{ label: 'p50', value: 42 }, { label: 'p99', value: 70 }],
  }
}

function svgArgs() {
  return { title: 'Service topology', description: 'Gateway -> App -> Database', svg: SVG_SOURCE }
}

async function execute(ctx: Context, name: string, args: unknown) {
  return await executeModelToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId(`visual-${name}`),
    name,
    arguments: args,
  })
}

test('the chart tool returns the canonical fact, exact text and NO presentation meta', async () => {
  const { ctx } = mountVisualTools()
  const result = await execute(ctx, CHART_TOOL_NAME, chartArgs())
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(Object.hasOwn(result, 'meta'), false, 'revised D0: no presentationMeta on any path')
  const text = JSON.stringify(result.content)
  assert.match(text, /p50 {2}42 ms/u)
  assert.match(text, /2 supplied values/u)
  assert.match(text, /visual-v1:/u)
  assert.equal(result.isError === false && (result.value as { version?: number }).version, 1)
  assert.equal(result.isError === false && (result.value as { type?: string }).type, 'chart')
})

test('the SVG tool returns a credential whose digest matches the durable source, with NO meta', async () => {
  const { ctx } = mountVisualTools()
  const result = await execute(ctx, SVG_TOOL_NAME, svgArgs())
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(Object.hasOwn(result, 'meta'), false)
  const text = JSON.stringify(result.content)
  assert.match(text, /Service topology/u)
  assert.match(text, /SVG source available/u)
  const line = (result.content as Array<{ type: string; text?: string }>).find(block => block.type === 'text' && block.text?.startsWith('visual-v1:'))
  assert.ok(line?.text !== undefined)
  const fact = JSON.parse(line.text.slice('visual-v1:'.length)) as { digest: string; bytes: number }
  assert.equal(fact.digest, svgDigest(SVG_SOURCE))
  assert.equal(fact.bytes, Buffer.byteLength(SVG_SOURCE))
})

test('invalid chart input fails closed with a readable reason and no meta', async () => {
  const { ctx } = mountVisualTools()
  const result = await execute(ctx, CHART_TOOL_NAME, { ...chartArgs(), series: [{ label: 'only', value: 1 }] })
  assert.equal(result.isError, true)
  assert.equal(Object.hasOwn(result, 'meta'), false)
  assert.match(JSON.stringify(result.content), /between 2 and 12/u)
})

test('an unsafe SVG is refused by the admission gate and produces no result fact', async () => {
  const { ctx } = mountVisualTools()
  const result = await execute(ctx, SVG_TOOL_NAME, {
    title: 'Bad',
    description: 'bad figure',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><script>alert(1)</script></svg>',
  })
  assert.equal(result.isError, true)
  assert.equal(Object.hasOwn(result, 'meta'), false)
  assert.match(JSON.stringify(result.content), /SVG rejected/u)
})

test('an unrelated volatile path does not reconcile even when the desired value differs', () => {
  const ctx = mountRegistry()
  let enabled = true
  applyVisualTools(ctx, { enabled: { get: () => enabled } } as never)
  const original = ctx.tools.get(CHART_TOOL_NAME)
  enabled = false
  ctx.emit('loader/volatile-update', [['theme']])
  assert.equal(ctx.tools.get(CHART_TOOL_NAME), original)
  ctx.emit('loader/volatile-update', [['enabled']])
  assert.equal(ctx.tools.get(CHART_TOOL_NAME), undefined)
})

test('a visible same-name definition is never shadowed at mount', () => {
  const ctx = mountRegistry()
  ctx.tools.register(defineTool({
    name: CHART_TOOL_NAME,
    description: 'business tool',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'business',
  }))
  assert.throws(
    () => applyVisualTools(ctx, { enabled: { get: () => true } } as never),
    /name conflict/u,
  )
})

/** Read the underlying failures without depending on Cordis's nesting of
 * AggregateError at each synchronous event boundary. */
function eventFailures(error: unknown): unknown[] {
  return error instanceof AggregateError ? error.errors.flatMap(eventFailures) : [error]
}

test('a throwing tools/change listener never strands the other registrations on Off', () => {
  const { ctx, applied, setEnabled } = mountVisualTools()
  // A Host listener that throws on every removal notification: the first
  // disposer's synchronous `tools/change` emit propagates the failure.
  const off = ctx.on('tools/change', () => { throw new Error('tools/change listener exploded') })
  assert.throws(() => setEnabled(false), (error: unknown) => {
    assert.ok(error instanceof AggregateError, `every release failure is surfaced together: ${String(error)}`)
    const failures = eventFailures(error)
    assert.equal(failures.length, 3, 'ALL THREE disposers ran despite the first one throwing')
    for (const failure of failures) assert.match(String(failure), /tools\/change listener exploded/u)
    return true
  })
  assert.equal(ctx.tools.get(CHART_TOOL_NAME), undefined)
  assert.equal(ctx.tools.get(SVG_TOOL_NAME), undefined, 'the SVG disposer was not skipped')
  assert.equal(ctx.tools.get(PRESENT_VISUAL_TOOL_NAME), undefined, 'the present_visual disposer was not skipped')
  assert.equal(applied(), false, 'the group status reflects the real registry')
  // Once the broken Host listener is gone, the switch is applicable again.
  off()
  setEnabled(true)
  assert.equal(applied(), true)
  assert.deepEqual(
    ctx.tools.getAll().map(schema => schema.name).sort(),
    [CHART_TOOL_NAME, PRESENT_VISUAL_TOOL_NAME, SVG_TOOL_NAME].sort(),
  )
})

test('a tools/change listener that re-enables mid-release settles on the newest target', () => {
  const ctx = mountRegistry()
  let enabled = true
  applyVisualTools(ctx, { enabled: { get: () => enabled } } as never)
  let reentered = false
  // A Host listener re-enters the switch SYNCHRONOUSLY from the chart disposer:
  // it commits On and emits the Loader event while Off is still releasing.
  const off = ctx.on('tools/change', () => {
    if (reentered || ctx.tools.get(CHART_TOOL_NAME) !== undefined) return
    reentered = true
    enabled = true
    ctx.emit('loader/volatile-update', [['enabled']])
  })

  enabled = false
  ctx.emit('loader/volatile-update', [['enabled']])
  off()
  assert.equal(reentered, true, 'the reentrant listener really fired during the release')
  const status = ctx.get(VISUAL_TOOLS_STATUS_SERVICE) as VisualToolsRuntimeStatus
  assert.equal(status.applied(), true, 'the newest target (On) owns a complete group')
  assert.deepEqual(
    ctx.tools.getAll().map(schema => schema.name).sort(),
    [CHART_TOOL_NAME, PRESENT_VISUAL_TOOL_NAME, SVG_TOOL_NAME].sort(),
    'the outer release never clobbered or disposed the re-registered group',
  )

  // The serialized final state is reachable again: a later Off releases ALL.
  enabled = false
  ctx.emit('loader/volatile-update', [['enabled']])
  assert.equal(ctx.tools.get(CHART_TOOL_NAME), undefined)
  assert.equal(ctx.tools.get(SVG_TOOL_NAME), undefined)
  assert.equal(ctx.tools.get(PRESENT_VISUAL_TOOL_NAME), undefined)
  assert.equal(status.applied(), false)
})

test('a newer target queued during a THROWING release is still applied', () => {
  const ctx = mountRegistry()
  let enabled = true
  applyVisualTools(ctx, { enabled: { get: () => enabled } } as never)
  let reentered = false
  const off = ctx.on('tools/change', () => {
    // Removal notifications throw; registration notifications do not. The
    // first removal also commits On and emits the Loader event synchronously.
    if (ctx.tools.get(CHART_TOOL_NAME) !== undefined) return
    if (!reentered) {
      reentered = true
      enabled = true
      ctx.emit('loader/volatile-update', [['enabled']])
    }
    throw new Error('tools/change removal exploded')
  })

  enabled = false
  // Only the CHART removal finds the chart already gone from the registry, so
  // exactly one release failure is collected and surfaced as itself.
  assert.throws(() => ctx.emit('loader/volatile-update', [['enabled']]), (error: unknown) => {
    const failures = eventFailures(error)
    assert.equal(failures.length, 1)
    assert.match(String(failures[0]), /tools\/change removal exploded/u)
    return true
  })
  off()
  assert.equal(reentered, true, 'the reentrant listener fired during the failing release')
  const status = ctx.get(VISUAL_TOOLS_STATUS_SERVICE) as VisualToolsRuntimeStatus
  assert.equal(status.applied(), true, 'the newest target survives the throwing transition')
  assert.deepEqual(
    ctx.tools.getAll().map(schema => schema.name).sort(),
    [CHART_TOOL_NAME, PRESENT_VISUAL_TOOL_NAME, SVG_TOOL_NAME].sort(),
  )
})

test('disposing the owning fiber releases all registrations and the status service', async () => {
  const ctx = mountRegistry()
  const fiber = await ctx.plugin({
    name: 'visual-tools-fiber-probe',
    inject: ['tools'],
    Config,
    apply: applyVisualTools,
  })
  assert.notEqual(ctx.tools.get(CHART_TOOL_NAME), undefined)
  assert.notEqual(ctx.tools.get(SVG_TOOL_NAME), undefined)
  assert.notEqual(ctx.get(VISUAL_TOOLS_STATUS_SERVICE), undefined)

  await fiber.dispose()
  assert.equal(ctx.tools.get(CHART_TOOL_NAME), undefined)
  assert.equal(ctx.tools.get(SVG_TOOL_NAME), undefined)
  assert.equal(ctx.get(VISUAL_TOOLS_STATUS_SERVICE), undefined,
    'the fiber-owned status service is released with the registrations')
})

test('a foreign present_visual owner blocks the WHOLE enable, leaving no partial group', () => {
  const { ctx, applied, setEnabled } = mountVisualTools(false)
  const foreign = defineTool({
    name: PRESENT_VISUAL_TOOL_NAME,
    description: 'foreign publication tool',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'foreign',
  })
  const releaseForeign = ctx.tools.register(foreign)

  assert.throws(() => setEnabled(true), (error: unknown) => {
    const failures = eventFailures(error)
    assert.equal(failures.length, 1)
    assert.match(String(failures[0]), /name conflict/u)
    return true
  })
  assert.equal(applied(), false)
  assert.equal(ctx.tools.get(CHART_TOOL_NAME), undefined, 'the chart registration was rolled back')
  assert.equal(ctx.tools.get(SVG_TOOL_NAME), undefined, 'the SVG registration was rolled back')
  assert.equal(ctx.tools.get(PRESENT_VISUAL_TOOL_NAME), foreign, 'the foreign definition is never shadowed')

  releaseForeign()
  setEnabled(true)
  assert.equal(applied(), true)
})

/** A Host registry whose official `agents.turnBoundaryOf` reports one open
 *  step boundary. */
function mountWithBoundary(): { ctx: Context; boundary: { openTurnStartSeq: number | null; lastStepStartSeq: number | null; lastStepBoundary: { kind: 'start' | 'end'; seq: number } | null; lastTurn: number } } {
  const ctx = new Context()
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('systemPrompt', {
    tools: () => {},
    section: () => () => {},
  })
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('sessionQuery', {
    observeSession: async () => { throw new Error('this suite never observes a Session') },
  })
  const boundary = {
    openTurnStartSeq: 3,
    lastStepStartSeq: 7,
    lastStepBoundary: { kind: 'start' as const, seq: 7 },
    lastTurn: 1,
  }
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('agents', {
    get: () => undefined,
    turnBoundaryOf: () => boundary,
  })
  new ToolRuntime(ctx)
  // Test-owned registry: the official native executor supplies the batch
  // settlement the production Base row would provide.
  ctx.tools.setRoot(new NativeToolRegistry())
  return { ctx, boundary }
}

/** The contract-visible projection callback of one registered generator. */
function projectContentOf(ctx: Context, name: string) {
  const definition = ctx.tools.get(name)
  assert.ok(definition?.projectContent !== undefined, `${name} declares projectContent`)
  return definition.projectContent.bind(definition)
}

test('a generating result inside an open model step projects its stable reference before the fact', async () => {
  const { ctx } = mountWithBoundary()
  applyVisualTools(ctx, { enabled: { get: () => true } } as never)
  const projected = projectContentOf(ctx, CHART_TOOL_NAME)
  const session = { id: 'session-probe' }
  const result = await executeModelToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId('call-ref'),
    name: CHART_TOOL_NAME,
    arguments: chartArgs(),
  })
  assert.equal(result.isError, false)
  const content = projected(
    { agent: { session }, callId: ToolCallId('call-ref') } as never,
    result as never,
  )
  assert.ok(content !== undefined, 'a root call with the supplied open step gets a reference')
  const texts = content.map(block => block.type === 'text' ? block.text : '')
  assert.equal(texts.length, 3)
  assert.match(texts[1] as string, /^visual-ref-v2:sv2_[0-9a-f]{20}$/u)
  assert.match(texts[2] as string, /^visual-v1:/u, 'the fact stays the LAST block')
  // The ref is the documented tuple projection, not an arbitrary id.
  assert.equal(
    texts[1],
    `visual-ref-v2:${visualReference({ turn: 1, stepStartSeq: 7, callId: 'call-ref' })}`,
  )
})

test('an agentless, nested or failed generating call projects no reference', async () => {
  const { ctx } = mountWithBoundary()
  applyVisualTools(ctx, { enabled: { get: () => true } } as never)
  const projected = projectContentOf(ctx, CHART_TOOL_NAME)
  const blocks = chartContentBlocks(chartFactFromArgs(chartArgs()))
  // Agentless: the direct registry call used by other suites.
  assert.equal(projected({ callId: ToolCallId('c1') } as never, { isError: false, content: blocks } as never), undefined)
  // Nested PTC dispatch.
  assert.equal(
    projected({ agent: { session: { id: 's' } }, callId: ToolCallId('c2'), parent: Symbol('parent') } as never,
      { isError: false, content: blocks } as never),
    undefined,
  )
  assert.equal(projected({ agent: { session: { id: 's' } }, callId: ToolCallId('plain') } as never,
    { isError: false, content: [{ type: 'text', text: 'no trailing fact' }] } as never), undefined)
  // A failed result never gains a reference.
  assert.equal(
    projected({ agent: { session: { id: 's' } }, callId: ToolCallId('c3') } as never,
      { isError: true, content: blocks } as never),
    undefined,
  )
})

test('present_visual refuses agentless, nested, empty, oversized, duplicated and malformed arguments', async () => {
  const { ctx } = mountWithBoundary()
  applyVisualTools(ctx, { enabled: { get: () => true } } as never)
  const ref = 'sv2_0123456789abcdef0123'
  const run = async (visuals: unknown) => executeModelToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId('call-present'),
    name: PRESENT_VISUAL_TOOL_NAME,
    arguments: visuals,
  })
  // Empty.
  assert.equal((await run({ visuals: [] })).isError, true)
  // More than the hard cap.
  const tooMany = Array.from({ length: 9 }, (_, index) => ({ ref: `sv2_${String(index).padStart(20, '0')}` }))
  assert.equal((await run({ visuals: tooMany })).isError, true)
  // Agentless: the schema passes, the body refuses BEFORE any identity work.
  const agentless = await run({ visuals: [{ ref }] })
  assert.equal(agentless.isError, true)
  assert.match(JSON.stringify(agentless.content), /requires an agent Session/u)
  const definition = ctx.tools.get(PRESENT_VISUAL_TOOL_NAME)!
  await assert.rejects(() => definition.execute({ visuals: [{ ref }] }, {
    agent: { session: { id: 's' } }, parent: Symbol('nested'), signal: new AbortController().signal,
  } as never), /top-level model tool call/u)
  // Duplicated refs are rejected by the schema-level body check.
  const duplicated = await run({ visuals: [{ ref }, { ref }] })
  assert.equal(duplicated.isError, true)
  // A malformed ref never satisfies the parameter contract.
  const malformed = await run({ visuals: [{ ref: 'not-a-ref' }] })
  assert.equal(malformed.isError, true)
})

test('present_visual declares its concurrency safety and its exact output shape', () => {
  const { ctx } = mountWithBoundary()
  applyVisualTools(ctx, { enabled: { get: () => true } } as never)
  const definition = ctx.tools.get(PRESENT_VISUAL_TOOL_NAME)
  assert.ok(definition !== undefined)
  // A well-formed argument set classifies as concurrency safe: the tool never
  // waits for a same-step source, it refuses it.
  assert.equal(
    definition.isConcurrencySafe?.({ visuals: [{ ref: 'sv2_0123456789abcdef0123' }] }),
    true,
    'a same-step source is refused, never waited for',
  )
  assert.equal(Object.hasOwn(definition, 'meta'), false)
  const schema = JSON.stringify(definition.output.schema)
  assert.match(schema, /"published"/u)
  assert.match(schema, /"version"/u)
  assert.doesNotMatch(schema, /callId|turn|title|path|bytes/u, 'no redundant authority crosses the output contract')
})

/** A registry whose `sessionQuery` observation is under test control. */
function mountWithControlledObservation(boundaryState: {
  openTurnStartSeq: number | null
  lastStepStartSeq: number | null
  lastStepBoundary: { kind: 'start' | 'end'; seq: number } | null
  lastTurn: number
}): {
  ctx: Context
  boundary: typeof boundaryState
  /** Resolve the suspended observation with the given committed events. */
  releaseObservation(events: readonly { type: string }[], source?: 'live' | 'prepared', sessionId?: string): void
  /** Whether the observation lease was disposed. */
  leaseDisposed(): boolean
  /** Whether an observation was requested at all. */
  observed(): boolean
} {
  const ctx = new Context()
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('systemPrompt', {
    tools: () => {},
    section: () => () => {},
  })
  let disposed = false
  let requested = false
  let resolvePending: ((value: unknown) => void) | undefined
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('sessionQuery', {
    observeSession: async () => {
      requested = true
      const value = await new Promise(resolve => { resolvePending = resolve })
      return { ...(value as object), [Symbol.dispose]: () => { disposed = true } }
    },
  })
  const boundary = boundaryState
  ;(ctx as unknown as { provide(name: string, value: object): void }).provide('agents', {
    get: () => undefined,
    // The real turnBoundaryOf hands out a fresh projection value per read;
    // returning one shared object would let a later mutation rewrite the tool
    // body's OWN fence.
    turnBoundaryOf: () => ({ ...boundary, lastStepBoundary: boundary.lastStepBoundary === null ? null : { ...boundary.lastStepBoundary } }),
  })
  new ToolRuntime(ctx)
  // Test-owned registry: the official native executor supplies the batch
  // settlement the production Base row would provide.
  ctx.tools.setRoot(new NativeToolRegistry())
  return {
    ctx,
    boundary,
    releaseObservation(events, source = 'live', sessionId = SESSION_ID): void {
      const resolve = resolvePending
      assert.ok(resolve !== undefined, 'the tool body must request an observation before it can be released')
      resolvePending = undefined
      resolve({
        source,
        header: { id: sessionId },
        cursor: events.length - 1,
        data: {
          readEvents: async (from = 0, to = events.length) => events.slice(from, to),
        },
      })
    },
    leaseDisposed: () => disposed,
    observed: () => requested,
  }
}

const SESSION_ID = 'session-observation-probe'

/** Install the production row over an agent-shaped `exec`. */
function installPresentProbe(ctx: Context): void {
  applyVisualTools(ctx, { enabled: { get: () => true } } as never)
}

test('present_visual rejects a boundary change across its observation and releases the lease', async () => {
  const boundary = {
    openTurnStartSeq: 3 as number | null,
    lastStepStartSeq: 7 as number | null,
    lastStepBoundary: { kind: 'start' as 'start' | 'end', seq: 7 },
    lastTurn: 1,
  }
  const probe = mountWithControlledObservation(boundary)
  installPresentProbe(probe.ctx)
  const definition = probe.ctx.tools.get(PRESENT_VISUAL_TOOL_NAME)
  assert.ok(definition !== undefined)
  const exec = {
    callId: ToolCallId('call-present'),
    agent: { session: { id: SESSION_ID } },
    signal: new AbortController().signal,
    deferContext: () => {},
    concludeTurn: () => {},
    token: Symbol('token'),
    rootCallId: ToolCallId('call-present'),
    name: PRESENT_VISUAL_TOOL_NAME,
    arguments: {},
  }
  const running = definition.execute(
    { visuals: [{ ref: 'sv2_0123456789abcdef0123' }] },
    exec as never,
  )
  // The observation is suspended and the turn advances to a DIFFERENT open
  // step underneath it: the boundary is still a legal open step, so only the
  // before/after comparison can catch the change.
  assert.equal(probe.observed(), true)
  probe.boundary.lastStepBoundary = { kind: 'start', seq: 11 }
  probe.boundary.lastStepStartSeq = 11
  probe.releaseObservation([])
  await assert.rejects(running, /boundary changed/u)
  assert.equal(probe.leaseDisposed(), true, 'the observation lease is released on the refusal path')
})

test('present_visual surfaces an aborted observation as cancellation and still releases the lease', async () => {
  const probe = mountWithControlledObservation({
    openTurnStartSeq: 3,
    lastStepStartSeq: 7,
    lastStepBoundary: { kind: 'start', seq: 7 },
    lastTurn: 1,
  })
  installPresentProbe(probe.ctx)
  const definition = probe.ctx.tools.get(PRESENT_VISUAL_TOOL_NAME)
  assert.ok(definition !== undefined)
  const controller = new AbortController()
  const running = definition.execute(
    { visuals: [{ ref: 'sv2_0123456789abcdef0123' }] },
    {
      callId: ToolCallId('call-present-abort'),
      agent: { session: { id: SESSION_ID } },
      signal: controller.signal,
      deferContext: () => {},
      concludeTurn: () => {},
      token: Symbol('token'),
      rootCallId: ToolCallId('call-present-abort'),
      name: PRESENT_VISUAL_TOOL_NAME,
      arguments: {},
    } as never,
  )
  controller.abort(new Error('the caller cancelled the turn'))
  probe.releaseObservation([])
  await assert.rejects(running, /the caller cancelled the turn/u)
  assert.equal(probe.leaseDisposed(), true, 'an aborted read never leaks the lease')
})

test.each([
  { source: 'prepared' as const, sessionId: SESSION_ID, reason: /requires a live Session observation/u },
  { source: 'live' as const, sessionId: 'different-session', reason: /could not confirm the executing Session identity/u },
])('present_visual refuses a $source observation for $sessionId and releases the lease', async ({ source, sessionId, reason }) => {
  const probe = mountWithControlledObservation({
    openTurnStartSeq: 3,
    lastStepStartSeq: 7,
    lastStepBoundary: { kind: 'start', seq: 7 },
    lastTurn: 1,
  })
  installPresentProbe(probe.ctx)
  const definition = probe.ctx.tools.get(PRESENT_VISUAL_TOOL_NAME)
  assert.ok(definition !== undefined)
  const running = definition.execute(
    { visuals: [{ ref: 'sv2_0123456789abcdef0123' }] },
    {
      callId: ToolCallId('call-present-prepared'),
      agent: { session: { id: SESSION_ID } },
      signal: new AbortController().signal,
      deferContext: () => {},
      concludeTurn: () => {},
      token: Symbol('token'),
      rootCallId: ToolCallId('call-present-prepared'),
      name: PRESENT_VISUAL_TOOL_NAME,
      arguments: {},
    } as never,
  )
  assert.equal(probe.observed(), true)
  probe.releaseObservation([], source, sessionId)
  await assert.rejects(running, reason)
  assert.equal(probe.leaseDisposed(), true)
})

test('a synchronous tools/change observer sees the running transition, and only the settled group is consistent', () => {
  const { ctx, applied, setEnabled } = mountVisualTools(false)
  // Record EVERY synchronous registry snapshot the official notifications expose.
  const snapshots: string[][] = []
  const record = (): void => {
    snapshots.push(ctx.tools.getAll().map(schema => schema.name).sort())
  }
  const off = ctx.on('tools/change', record)

  snapshots.length = 0
  setEnabled(true)
  // The registry publishes one notification per registration, so the running
  // transition is observable — this is the REAL contract, not observer
  // isolation. Each snapshot is a growing prefix of the fixed order.
  assert.deepEqual(snapshots, [
    [CHART_TOOL_NAME],
    [CHART_TOOL_NAME, SVG_TOOL_NAME],
    [CHART_TOOL_NAME, PRESENT_VISUAL_TOOL_NAME, SVG_TOOL_NAME].sort(),
  ], 'notifications are per-registration, so a running transition is visible')
  // Settled state AFTER the drain: the complete group, reported honestly.
  assert.equal(applied(), true)
  assert.deepEqual(
    ctx.tools.getAll().map(schema => schema.name).sort(),
    [CHART_TOOL_NAME, PRESENT_VISUAL_TOOL_NAME, SVG_TOOL_NAME].sort(),
  )

  snapshots.length = 0
  setEnabled(true)
  assert.deepEqual(snapshots, [], 're-applying On never registers again')
  setEnabled(false)
  assert.deepEqual(snapshots, [
    [CHART_TOOL_NAME, SVG_TOOL_NAME].sort(),
    [CHART_TOOL_NAME],
    [],
  ], 'release runs in reverse order and the running transition is likewise visible')
  assert.equal(applied(), false)
  assert.deepEqual(ctx.tools.getAll().map(schema => schema.name), [])
  snapshots.length = 0
  setEnabled(false)
  assert.deepEqual(snapshots, [], 're-applying Off never releases again')
  off()
})

test.each([SVG_TOOL_NAME, PRESENT_VISUAL_TOOL_NAME])('registration failure at %s leaves no half-enabled settled group', (failing) => {
  const { ctx, applied, setEnabled } = mountVisualTools(false)
  const tools = ctx.reflect.get('tools') as ToolRuntime
  const originalRegister = tools.register
  let attempts = 0
  tools.register = function (definition) {
    if (definition.name === failing) {
      attempts += 1
      throw new Error('registry refused the definition')
    }
    return originalRegister.call(this, definition)
  }
  const snapshots: string[][] = []
  ctx.on('tools/change', () => { snapshots.push(ctx.tools.getAll().map(schema => schema.name)) })

  try {
    assert.throws(() => setEnabled(true), (error: unknown) => {
    const failures = eventFailures(error)
    assert.equal(failures.length, 1)
    assert.match(String(failures[0]), /registry refused the definition/u)
    return true
  })
    assert.equal(attempts, 1)
    // The chart WAS visible during the transition (the per-registration
    // notification is real), and the rollback removed it again.
    assert.deepEqual(snapshots[0], [CHART_TOOL_NAME], 'the intermediate addition is observable')
    assert.deepEqual(ctx.tools.getAll().map(schema => schema.name), [], 'the settled group is all-or-none')
    assert.equal(applied(), false, 'the settled status never claims a registration the registry lost')
  } finally {
    tools.register = originalRegister
  }
})
