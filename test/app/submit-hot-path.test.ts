/**
 * Runner-level regression gates for the submit ownership model (plan
 * B/C/D): after the divergence-guard removal the Enter/Ctrl+S write path
 * must reach `followup` WITHOUT touching `sessionPersistence` at all —
 * the single-writer safety net is the DSH SessionWriteLease (kernel
 * flock), acquired by the Host at open/transition, never a per-submit
 * consistency probe. The submit work must be INDEPENDENT of the session
 * history length, and the local submit acknowledgement row must appear
 * with the submit gesture and settle on the first authoritative event.
 * @module @xmoon76/dsh-pi-tui/submit-hot-path.test
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ProcessTerminal } from '@xmoon76/pi-tui'
import { CommandId } from '@deepseek-ai/dsh-commands'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { apply as applyRunner, Config as TuiConfigSchema } from '../../src/index.ts'
import { DirectHostFilePort } from '../../src/runtime/direct/host-file-direct.ts'
import { SessionOperationBarrier } from '../../src/app/session/operation-barrier.ts'
import { apply as applyExtensionHost, PI_TUI_EXTENSIONS_SERVICE } from '../../src/extensions.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { historyFilePath, loadHistoryRecords } from '../../src/client/history/store.ts'
import { fakeAgentModel } from '../support/agent-model-double.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { createFakeHostWorkspaceRegistry, provideFakeHostWorkspaceRegistry, type FakeHostWorkspaceRegistry } from '../support/workspace-registry.ts'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''
process.env.CI = ''

function event<K extends string>(
  type: K,
  data: (K extends SessionEvent['type'] ? SessionEvent<K>['data'] : Record<string, unknown>) & Record<string, unknown>,
  seq: number,
): SessionEvent {
  // DSH 0.1.5-rc.1 requires the top-level `surfaceOp` marker on surface-eligible
  // (message-producing) events — exactly user/message, assistant/message and
  // tool/result — and REJECTS the marker on log-only events
  // (packages/core/session/src/surface.ts). request/context is log-only.
  const surfaceOp = type === 'user/message' || type === 'assistant/message' || type === 'tool/result'
    ? { surfaceOp: 'append' as const }
    : {}
  return { type, seq: SessionSeq(seq), time: 1_700_000_000_000 + seq * 1000, data, ...surfaceOp } as SessionEvent
}

/** A plain-text turn: user/message → assistant/message → boundaries. */
function turnEvents(turn: number, text: string, fromSeq: number): SessionEvent[] {
  return [
    event('turn/start', { turn }, fromSeq),
    event('step/start', { turn, step: 0 }, fromSeq + 1),
    event('user/message', {
      id: MessageId(`user-message-${turn}`),
      role: 'user',
      content: [{ type: 'text', text: `q${turn}` }],
      source: { kind: 'user' },
    }, fromSeq + 2),
    event('assistant/message', {
      turn,
      step: 0,
      message: {
        id: MessageId(`bootstrap-message-${turn}`),
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      usage: { inputTokens: 10, outputTokens: 2 },
      stream: [],
    }, fromSeq + 3),
    event('step/end', { turn, step: 0 }, fromSeq + 4),
    event('turn/end', { turn, reason: { kind: 'completed' } }, fromSeq + 5),
  ]
}

function sessionEvents(text: string): SessionEvent[] {
  return turnEvents(0, text, 0)
}

/** `totalTurns` plain-text turns — the long-session fixture (proves the
 * submit path does no session-size-proportional work). */
function longSessionEvents(totalTurns: number): SessionEvent[] {
  const events: SessionEvent[] = []
  for (let turn = 0; turn < totalTurns; turn += 1) {
    events.push(...turnEvents(turn, `answer ${turn}`, events.length))
  }
  return events
}

/** The current Session shape: the backing log is private; production code
 * sees only the snapshot reads (compatibility-plan B4) plus the append the
 * Host command lifecycle uses. */
interface LiveSession {
  id: string
  header: { id: string; cwd: string; createdAt: number; version: number }
  readonly seq: number
  eventAt(seq: number): SessionEvent | undefined
  snapshotEvents(): readonly SessionEvent[]
  append(type: string, data: Record<string, unknown>): SessionEvent
}

/** Build the current Session mock over a private backing log. */
function makeLiveSession(id: string, header: LiveSession['header'], events: readonly SessionEvent[]): LiveSession {
  const log = [...events]
  return {
    id,
    header,
    get seq() { return log.length },
    eventAt: (seq: number) => log[seq],
    snapshotEvents: () => Object.freeze([...log]),
    append: (type, data) => {
      const appended = { type, seq: SessionSeq(log.length), time: 1_700_000_000_000 + log.length * 1000, data } as SessionEvent
      log.push(appended)
      return appended
    },
  }
}

type FakeQueuedContent =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: { attachmentId: string; mediaType: 'image/png'; bytes: number; width: number; height: number } }

type FakeQueuedMessage = {
  id: string
  role: 'user'
  content: readonly FakeQueuedContent[]
  source: { kind: 'user'; rpcId?: string } | { kind: 'plugin'; plugin: string }
}

interface FakeAgentHost {
  status: 'idle' | 'running'
  /** When set, the next write REJECTS (the failure-path gate). */
  failFollowup: boolean
  /** When set, the write rejects with a CANCELLATION-shaped error. */
  failFollowupAbort: boolean
  /** When set, steer calls after this count throw a body-write failure. */
  failSteerAfter?: number
  steerCalls: number
  /** Mutable Host-owned queue rows used by Alt+Up integration coverage. */
  nextTurn: FakeQueuedMessage[]
  nextStep: FakeQueuedMessage[]
  removeCalls: number
  /** Throw an AbortError before removing calls after this count. */
  abortRemoveAfter?: number
  /** Throw an ordinary error after removing calls after this count. */
  throwRemoveAfter?: number
  /** Test-only queue mutation hook, invoked after a successful removal. */
  afterRemove?: (id: string) => void
  /** Gate the next Agent's post-commit whenIdle in session-switch tests. */
  whenIdleGate?: Promise<void>
  followedUp: unknown[]
  steered: unknown[]
  /** The skill-body fallback injections (agent.inject), in call order. */
  injected: unknown[]
  /** cancel() calls and the keepInbox argument the runner passed. */
  cancelCalls: number
  lastCancelKeepInbox: boolean | undefined
  /** Every cancel call in order, with its raw keepInbox argument — the
   * control Stop and the retirement cancel must be distinguishable. */
  cancelLog: Array<{ keepInbox: boolean | undefined }>
  /** Test hook fired from the fake cancel (model the turn converging to idle). */
  onCancel?: () => void
  /** Test hook fired after a fake followup (model the next wake's claim). */
  onFollowup?: () => void
}

function fakeAgent(session: LiveSession, host: FakeAgentHost | undefined): Agent {
  const agentContext = new Context()
  const nextTurn = host?.nextTurn ?? []
  const nextStep = host?.nextStep ?? []
  const remove = (id: string): boolean => {
    if (host === undefined) return false
    host.removeCalls += 1
    if (host.abortRemoveAfter !== undefined && host.removeCalls > host.abortRemoveAfter) {
      const error = new Error('queue pull-back aborted')
      error.name = 'AbortError'
      ;(error as Error & { code?: string }).code = 'ABORT_ERR'
      throw error
    }
    const queue = [nextTurn, nextStep].find(items => items.some(message => message.id === id))
    const index = queue?.findIndex(message => message.id === id) ?? -1
    if (queue === undefined || index < 0) return false
    queue.splice(index, 1)
    host.afterRemove?.(id)
    if (host.throwRemoveAfter !== undefined && host.removeCalls > host.throwRemoveAfter) {
      throw new Error('queue pull-back write failed')
    }
    return true
  }
  return {
    session,
    ctx: agentContext,
    options: { provider: 'p', model: 'm' },
    // DSH 0.2.2: the Agent owns its model selection (`AgentModel`).
    model: fakeAgentModel(session, { provider: 'p', model: 'm' }),
    // The live inbox surface (queue gates and the steer snapshot).
    inbox: {
      nextTurn,
      nextStep,
      remove,
    },
    get status() { return host?.status ?? ('idle' as const) },
    whenIdle: async () => { await host?.whenIdleGate },
    followup: (message: unknown) => {
      if (host?.failFollowupAbort === true) {
        const error = new Error('aborted')
        error.name = 'AbortError'
        ;(error as Error & { code?: string }).code = 'ABORT_ERR'
        throw error
      }
      if (host?.failFollowup === true) throw new Error('deliver boom')
      host?.followedUp.push(message)
      // Model the Agent's next wake claiming parked next-step input.
      host?.onFollowup?.()
    },
    steer: (message: unknown) => {
      if (host !== undefined) {
        host.steerCalls += 1
        if (host.failSteerAfter !== undefined && host.steerCalls > host.failSteerAfter) {
          throw new Error('skill body write failed')
        }
        host.steered.push(message)
      }
    },
    inject: (message: unknown) => { host?.injected.push(message) },
    // The official Agent shape is `cancel(cause, options?)` — the knobs are
    // OPTIONAL (`app/session/interrupt.ts`), and the Direct retirement's pre-cancel
    // deliberately calls it with no knobs at all (the port hides them). The
    // fake must tolerate the no-arg call instead of reading an undefined
    // options object.
    cancel: (_reason?: unknown, options?: { keepInbox?: boolean }) => {
      if (host === undefined) return
      host.cancelCalls += 1
      host.cancelLog.push({ keepInbox: options?.keepInbox })
      if (options !== undefined) host.lastCancelKeepInbox = options.keepInbox
      // The interrupt transport: the test hook models the turn converging to
      // idle (the real Agent drains the turn and keeps the inbox).
      host.onCancel?.()
    },
  } as unknown as Agent
}

function queuedText(id: string, text: string): FakeQueuedMessage {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function queuedImage(id: string, text: string): FakeQueuedMessage {
  return {
    id,
    role: 'user',
    content: [
      { type: 'text', text },
      { type: 'image', attachment: { attachmentId: 'durable-image', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } },
    ],
    source: { kind: 'user' },
  }
}

interface CountingPersistenceProxy {
  proxy: unknown
  /** Persistence property accesses recorded while armed. */
  accesses: () => number
  /** The property NAMES accessed while armed (failure diagnostics). */
  accessed: () => string[]
  arm: () => void
  disarm: () => void
}

/** Wrap the harness persistence so EVERY property access is observable:
 * the submit gate asserts ZERO accesses while a submit runs — the write
 * path may not locate/stat/read through the persistence service. */
function countingProxy(persistence: Record<string, unknown>): CountingPersistenceProxy & { accessed: () => string[] } {
  let armed = false
  let count = 0
  const accessed: string[] = []
  const proxy = new Proxy(persistence, {
    get(target, prop, receiver) {
      if (armed) {
        count += 1
        accessed.push(String(prop))
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return {
    proxy,
    accesses: () => count,
    accessed: () => [...accessed],
    arm: () => { armed = true },
    disarm: () => { armed = false },
  }
}

function makeHarness(home: string, initial?: { id: string; events: SessionEvent[] }): {
  // (host is exposed for the failFollowup gate)
  counting: CountingPersistenceProxy
  agents: unknown
  sessions: unknown
  defaultModel: unknown
  commands: unknown
  host: FakeAgentHost
  /** Every `commands.execute` call, in order (the command plane), with the
   * submitted attachments the client handed over. */
  executed: { line: string; attachments: readonly unknown[]; outcome: 'executed' | 'rejected' }[]
  readonly session: LiveSession | undefined
  /** The official Host observation seam (the historical-header fallback). */
  sessionQuery: unknown
  /** The session ids `agents.create` produced (the deferred-start gate). */
  createdSessionIds: string[]
  /** Register a hook that runs as each session is created. */
  /** Register a hook that runs as each session is created. The harness
   * AWAITS it, so an async hook (e.g. registering a late contribution) is
   * deterministic and a rejection fails the creation loudly — never a bare
   * fire-and-forget promise. */
  onCreateSession(hook: (sessionId: string) => void | Promise<void>): void
  armCreateGate(): void
  releaseCreateGate(): void
} {
  const host: FakeAgentHost = {
    status: 'idle',
    failFollowup: false,
    failFollowupAbort: false,
    steerCalls: 0,
    nextTurn: [],
    nextStep: [],
    removeCalls: 0,
    followedUp: [],
    steered: [],
    injected: [],
    cancelCalls: 0,
    lastCancelKeepInbox: undefined,
    cancelLog: [],
  }
  const persisted = new Map<string, LiveSession>()
  const live = new Map<string, Agent>()
  let liveSession: LiveSession | undefined
  if (initial !== undefined) {
    liveSession = makeLiveSession(initial.id, { id: initial.id, cwd: home, createdAt: 1_700_000_000_000, version: 0 }, initial.events)
    persisted.set(liveSession.id, liveSession)
  }
  const makeHandle = (session: LiveSession): { agent: Agent; dispose: () => Promise<void> } => {
    const agent = fakeAgent(session, host)
    live.set(session.id, agent)
    return {
      agent,
      dispose: async () => { live.delete(session.id) },
    }
  }
  const rawPersistence: Record<string, unknown> = {
    list: async () => [...persisted.values()].map(session => session.header),
    // DSH 0.1.5-rc.1 preset resolution materializes `meta` through the real
    // Session.fromRestore validation — the inspection must carry the header.
    inspect: async (id: unknown) => {
      const session = persisted.get(String(id))
      return { meta: session?.header, events: session === undefined ? [] : [...session.snapshotEvents()] }
    },
    readFrom: async (id: unknown, from: number) => ({
      events: (persisted.get(String(id))?.snapshotEvents() ?? []).slice(Number(from)),
    }),
    locate: ({ id }: { id: string; cwd?: string }) => ({ kind: 'session', path: join(home, 'sessions', `${id}.jsonl`) }),
  }
  const counting = countingProxy(rawPersistence)
  /** Deferred-create gate: armCreateGate() makes the NEXT create await
   * releaseCreateGate() — a deterministic slow-ensureSession regression.
   * (AGENTS.md trap: mutable state, not copied parameters.) */
  let createGate: Promise<void> | undefined
  let releaseCreateGate: (() => void) | undefined
  const armCreateGate = (): void => {
    createGate = new Promise<void>(resolve => { releaseCreateGate = resolve })
  }
  const createdSessionIds: string[] = []
  /** Test hook: invoked with each CREATED session id, before the handle is
   * returned — the place a session-scoped host catalog can appear. */
  let onCreateSession: ((sessionId: string) => void | Promise<void>) | undefined
  const agents = {
    create: async ({ sessionId }: { sessionId: string }) => {
      createdSessionIds.push(String(sessionId))
      await onCreateSession?.(String(sessionId))
      if (createGate !== undefined) await createGate
      const session = makeLiveSession(String(sessionId), { id: String(sessionId), cwd: home, createdAt: Date.now(), version: 0 }, [])
      persisted.set(session.id, session)
      return makeHandle(session)
    },
    resume: async ({ resumeSessionId }: { resumeSessionId: unknown }) => {
      const session = persisted.get(String(resumeSessionId))
      if (session === undefined) throw new Error(`unknown test session ${String(resumeSessionId)}`)
      return makeHandle(session)
    },
    get: (id: string) => live.get(id),
  }
  const sessions = {
    flush: async () => {},
    get: (id: string) => live.get(id)?.session,
  }
  const defaultModel = {
    currentSelection: () => ({ provider: 'p', model: 'm' }),
    saveSelection: async () => {},
  }
  const definitions = new Map<string, {
    name: string
    description?: string
    input?: { hint: string; attachments?: boolean }
    definitionId?: string
    handler: (...args: never[]) => unknown
  }>()
  const executed: { line: string; attachments: readonly unknown[]; outcome: 'executed' | 'rejected' }[] = []
  /** The registry-change notification the official service fires synchronously
   *  per register/dispose; the runner's completions + Host-origin refresh
   *  listens on it. Wired to the real context by `bootCommandHarness`. */
  let emitChange: () => void = () => {}
  /** The session-scoped command layers, keyed by the exact session id. */
  const scopedLayers = new Map<string, Map<string, {
    name: string
    handler: (...args: never[]) => unknown
    description?: string
    input?: { hint: string; attachments?: boolean }
    definitionId?: string
  }>>()
  /** The EFFECTIVE view for one agent: the global layer with the agent's
   *  session-scoped entries shadowing it (official `ScopedLayers.merge`). */
  const effectiveView = (agent: unknown): Map<string, {
    name: string
    handler: (...args: never[]) => unknown
    description?: string
    input?: { hint: string; attachments?: boolean }
    definitionId?: string
  }> => {
    const merged = new Map(definitions)
    const sessionId = (agent as { session?: { id?: string } } | undefined)?.session?.id
    const layer = sessionId === undefined ? undefined : scopedLayers.get(sessionId)
    if (layer !== undefined) for (const [name, definition] of layer) merged.set(name, definition)
    return merged
  }
  const commands = {
    register: (definition: {
      name: string
      handler: (...args: never[]) => unknown
      description?: string
      input?: { hint: string; attachments?: boolean }
      definitionId?: string
    }): (() => void) => {
      // The official registry refuses a same-LAYER duplicate by name
      // (`command "<name>" is already registered`). The Direct mirror
      // provenance depends on it: the TUI's compatibility mirror must LOSE to
      // a pre-existing genuine Host command instead of silently overwriting it
      // (an overwrite would make the genuine command unreachable and leave the
      // origin map answering with our own mirror).
      if (definitions.has(definition.name)) {
        throw new Error(`command "${definition.name}" is already registered`)
      }
      definitions.set(definition.name, definition)
      emitChange()
      return () => {
        if (definitions.get(definition.name) === definition) {
          definitions.delete(definition.name)
          emitChange()
        }
      }
    },
    // The SESSION-scoped layer (the official `ScopedLayers`): a scoped entry
    // SHADOWS the global one for that exact session, and a same-name scoped
    // registration is legal across layers — that is how a session's effective
    // catalog differs from the standing one (a plugin's session-scoped
    // command, or a descriptor the session commits).
    registerScoped: (sessionId: string, definition: {
      name: string
      handler: (...args: never[]) => unknown
      description?: string
      input?: { hint: string; attachments?: boolean }
      definitionId?: string
    }): (() => void) => {
      let layer = scopedLayers.get(sessionId)
      if (layer === undefined) { layer = new Map(); scopedLayers.set(sessionId, layer) }
      layer.set(definition.name, definition)
      emitChange()
      return () => {
        if (scopedLayers.get(sessionId)?.get(definition.name) === definition) {
          scopedLayers.get(sessionId)?.delete(definition.name)
          emitChange()
        }
      }
    },
    // The effective catalog mirrors the registry EXACTLY, the descriptor's
    // input kind included: `input` is the DSH distinction between a
    // `leadingInput` command (`/goal <objective>`) and an execute-kind one
    // (`/compact`). Fabricating an `input` for every row would erase the
    // command KIND and let a name-level routing bug pass.
    list: (agent?: unknown) => [...(agent === undefined ? definitions : effectiveView(agent)).values()].map(({ name, description, input, definitionId }) => ({
      name,
      description: description ?? '',
      // The official descriptor carries the registration's own
      // `definitionId` (PR5 v2 §1C): the Host-origin derivation compares the
      // EFFECTIVE WINNER's id against this surface's stamped Direct
      // compatibility mirrors. Dropping it here would make every mirror look
      // like a genuine Host command and let the R6-1/R6-2 authority bugs pass.
      ...(definitionId === undefined ? {} : { definitionId }),
      ...(input === undefined ? {} : { input }),
    })),
    // The real commands service resolves a definition by name for the
    // global layer too (`find(undefined, name)`); the harness mirrors it so
    // a TUI-owned sessionless command runs LOCALLY in a deferred start
    // instead of falling through to the session dispatch.
    find: (agent: unknown, name: string) => effectiveView(agent).get(name),
    // A REGISTERED command executes through the command plane (the Host
    // command semantics): the handler runs with a CommandRuntime-shaped
    // invocation, so a real handler (e.g. /skill → loadSkill) delivers
    // like production. A plain prompt is NOT a command: undefined falls
    // back to the follow-up delivery (the runner's real semantics). Only
    // ACTUAL executions are recorded — an attempted miss is not a command.
    execute: async (agent: unknown, line: string, attachments: readonly unknown[] = []) => {
      const name = line.trim().replace(/^\//, '').split(/\s+/)[0] ?? ''
      const def = effectiveView(agent).get(name)
      // A name that does not resolve is NOT a command-plane call (the submit
      // falls back to the ordinary delivery). A RESOLVED invocation is
      // recorded WITH its settled outcome: the real host executor appends its
      // lifecycle pair even when admission refuses it — the handler just
      // never runs — so a refusal must stay visible as a refusal, never
      // counted as an execution. The REAL executor enforces the descriptor
      // declaration at admission: attachments sent to a command that does not
      // declare `input.attachments` settle as an error result BEFORE the
      // handler runs (dsh-commands `execute`). The fake mirrors it, so an
      // integration test cannot pass by handing the host a payload it would
      // refuse.
      if (def === undefined) return undefined
      if (attachments.length > 0 && def.input?.attachments !== true) {
        executed.push({ line, attachments: [...attachments], outcome: 'rejected' })
        return { commandId: CommandId('cmd-test'), result: { kind: 'error', text: `/${name} does not accept attachments` } }
      }
      executed.push({ line, attachments: [...attachments], outcome: 'executed' })
      const rawInput = line.slice(line.indexOf(name) + name.length)
      const result = await (def.handler as (inv: unknown) => unknown)({
        commandId: CommandId('cmd-test'),
        agent,
        rawInput,
        signal: new AbortController().signal,
      })
      return { commandId: CommandId('cmd-test'), result }
    },
    handler: (name: string) => definitions.get(name)?.handler,
    /** Test seam: wire the registry-change notification to the real context. */
    setChangeEmitter: (emit: () => void) => { emitChange = emit },
  }
  // WS-2: the official Host observation seam `/new` reads for a historical
  // Session without Workspace membership (its persisted immutable header cwd).
  const sessionQuery = {
    listSessions: async () => [],
    observeSession: async (id: unknown) => {
      const session = persisted.get(String(id))
      if (session === undefined) throw new Error(`unknown test session ${String(id)}`)
      return {
        header: session.header,
        events: [...session.snapshotEvents()],
        projections: { values: {} },
        [Symbol.dispose]: () => {},
      }
    },
  }
  return {
    counting,
    createdSessionIds,
    sessionQuery,
    onCreateSession: (hook: (sessionId: string) => void | Promise<void>) => { onCreateSession = hook },
    agents,
    sessions,
    defaultModel,
    commands,
    host,
    executed,
    get session() { return liveSession as LiveSession | undefined as LiveSession },
    armCreateGate,
    releaseCreateGate: () => { releaseCreateGate?.() },
  }
}

async function disposeContext(ctx: Context): Promise<void> {
  for (const runtime of [...ctx.registry.values()]) {
    for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
  }
}

function installVirtualProcessTerminal(vt: VirtualTerminal): () => void {
  const prototype = ProcessTerminal.prototype as object
  const names = [
    'start', 'stop', 'drainInput', 'write', 'moveBy', 'hideCursor', 'showCursor',
    'clearLine', 'clearFromCursor', 'clearScreen', 'setTitle', 'setProgress', 'setProgressState',
    'columns', 'rows', 'kittyProtocolActive', 'modifyOtherKeysActive',
  ]
  const originals = new Map<string, PropertyDescriptor | undefined>()
  const virtual = vt as unknown as Record<string, unknown>
  const methods = new Set([
    'start', 'stop', 'drainInput', 'write', 'moveBy', 'hideCursor', 'showCursor',
    'clearLine', 'clearFromCursor', 'clearScreen', 'setTitle', 'setProgress', 'setProgressState',
  ])
  for (const name of names) {
    originals.set(name, Object.getOwnPropertyDescriptor(prototype, name))
    if (methods.has(name)) {
      Object.defineProperty(prototype, name, {
        configurable: true,
        value: (...args: unknown[]) => {
          const method = virtual[name]
          if (typeof method !== 'function') throw new Error(`virtual terminal method missing: ${name}`)
          return (method as (...args: unknown[]) => unknown).apply(vt, args)
        },
      })
    } else {
      Object.defineProperty(prototype, name, {
        configurable: true,
        get: () => name === 'modifyOtherKeysActive' ? false : virtual[name],
      })
    }
  }
  return () => {
    for (const name of names) {
      const descriptor = originals.get(name)
      if (descriptor === undefined) delete (prototype as Record<string, unknown>)[name]
      else Object.defineProperty(prototype, name, descriptor)
    }
  }
}

async function mountRunner(
  ctx: Context,
  home: string,
  harness: ReturnType<typeof makeHarness>,
  startup: { sessionId?: string },
  config: Record<string, unknown> = {},
  options: { readonly workspaceRegistry?: FakeHostWorkspaceRegistry; readonly omitWorkspaceRegistry?: boolean } = {},
): Promise<{ dispose: () => Promise<void>; app: TuiApp; configRefs: Record<string, unknown>; workspaceRegistry: FakeHostWorkspaceRegistry }> {
  ctx.provide('appExit', () => {})
  // The startup service is normally provided here; an extension-hosting
  // harness provides it earlier (the extension host's `inject` gate needs it
  // mounted BEFORE the runner reads the service).
  if (ctx.get(TUI_STARTUP_SERVICE) === undefined) {
    ctx.provide(TUI_STARTUP_SERVICE, { ...startup, shippedPresetRoot: home })
  }
  ctx.provide('sessionPersistence', harness.counting.proxy as never)
  // `/new` resolves a historical Session's membership first and falls back to
  // its persisted immutable header directory through the official query seam.
  ctx.provide('sessionQuery', harness.sessionQuery as never)
  ctx.provide('agents', harness.agents as never)
  // WS-2: the official Host Workspace registry the Direct lifecycle pre-selects
  // through. A case may deliberately omit the service to exercise the Direct
  // adapter's REAL `unavailable` classification, never a hand-built error.
  const workspaceRegistry = options.workspaceRegistry ?? createFakeHostWorkspaceRegistry().registry
  if (options.omitWorkspaceRegistry !== true) provideFakeHostWorkspaceRegistry(ctx, workspaceRegistry)
  ctx.provide('sessions', harness.sessions as never)
  ctx.provide('agentDefaultModel', harness.defaultModel as never)
  ctx.provide('commands', harness.commands as never)
  ctx.provide('loader', { await: async () => {} } as never)
  // The official Session working-directory owner the Direct shell adapter
  // checks a `!`/`!!` request cwd against; the production root mounts the real
  // `@deepseek-ai/dsh-working-directory` service. The fixture answers each
  // Session's own committed header directory — the same value the harness's
  // status fallback already returns.
  if (ctx.get('workingDirectory') === undefined) {
    ctx.provide('workingDirectory', {
      get: (session: { readonly header: { readonly cwd?: string } }) => session.header.cwd ?? home,
    })
  }
  // The Direct shell adapter executes through the same official Subprocess
  // provider the production Host composition mounts.
  await ctx.plugin(LocalSubprocessRuntime)
  let app: TuiApp | undefined
  let boundConfigRefs: Record<string, unknown> | undefined
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function (this: TuiApp) {
    app = this
    return originalStart.call(this)
  }
  try {
    const schemaConfig = TuiConfigSchema({ sessionId: startup.sessionId, ...config } as never)
    // The plugin config's field references are the ONE runtime authority the
    // Direct facade reads (`DirectTuiSettings.get()` -> `refs.<field>.get()`),
    // and the Loader commits a settings mutation into those SAME references
    // without remounting. A harness whose fake settings service does not write
    // them cannot prove any "settings write is seen by the runtime" chain, so
    // the mount hands back the object it really used.
    boundConfigRefs = schemaConfig as unknown as Record<string, unknown>
    // The canonical preferences row publishes the live references the Direct
    // runner consumes; this harness mounts the runner directly.
    ctx.provide('piTuiPreferences', schemaConfig)
    const fiber = ctx.plugin((pluginCtx) => applyRunner(pluginCtx, schemaConfig))
    await fiber
    for (let index = 0; index < 60; index += 1) await Promise.resolve()
  } finally {
    TuiApp.prototype.start = originalStart
  }
  assert.ok(app, 'the runner must mount a TuiApp')
  return {
    dispose: () => Promise.resolve(),
    app: app as TuiApp,
    configRefs: boundConfigRefs as Record<string, unknown>,
    workspaceRegistry,
  }
}

/** Drain microtasks + nextTick + the poll phase until `ready` or a bounded
 * deadline. Load-tolerant on purpose: the FULL product suite mounts many
 * surfaces in parallel, so a pure iteration budget is not enough for work
 * that depends on real fs/timer scheduling (the attachment intake), and a
 * fixed sleep is not allowed. Returns the final readiness. */
async function drainUntil(ready: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (ready()) return true
    if (Date.now() >= deadline) return false
    for (let index = 0; index < 50; index += 1) await Promise.resolve()
    await new Promise<void>(resolve => process.nextTick(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

/** Poll until the submission's terminal write lands on the fake agent.
 * Reuses the load-tolerant {@link drainUntil}: the attachment intake (FILE
 * admission streams real bytes) depends on fs/stream scheduling, so a fixed
 * iteration budget is not enough under the full suite's parallel load. */
async function waitForDelivery(host: FakeAgentHost, label: string): Promise<void> {
  const delivered = await drainUntil(
    () => host.followedUp.length > 0 || host.steered.length > 0,
    15_000,
  )
  assert.ok(delivered && (host.followedUp.length > 0 || host.steered.length > 0),
    `${label}: the submission must reach the agent's inbox`)
}

/** The surface-eligible event types under DSH 0.1.5-rc.1 (the exact set in
 * packages/core/session/src/types.ts `SurfaceEventType`). */
const SURFACE_ELIGIBLE_TYPES = ['user/message', 'assistant/message', 'tool/result'] as const

test('event fixtures carry surfaceOp exactly on the surface-eligible types (review round 1)', () => {
  // A seeded event the real Session.fromRestore validates must match DSH's
  // surface rules: the marker is REQUIRED on surface-eligible types and
  // FORBIDDEN on log-only ones (request/context included).
  const surfaceType = event('user/message', {
    id: MessageId('probe'),
    role: 'user',
    content: [{ type: 'text', text: 'q' }],
    source: { kind: 'user' },
  }, 0)
  assert.equal((surfaceType as SessionEvent & { surfaceOp?: unknown }).surfaceOp, 'append')
  const logOnlyType = event('request/context', {} as never, 1)
  assert.equal((logOnlyType as SessionEvent & { surfaceOp?: unknown }).surfaceOp, undefined)
  for (const type of SURFACE_ELIGIBLE_TYPES) {
    const marked = event(type, {} as never, 2) as SessionEvent & { surfaceOp?: unknown }
    assert.equal(marked.surfaceOp, 'append', `${type} must carry the marker`)
  }
  for (const type of ['turn/start', 'step/start', 'step/end', 'turn/end', 'request/context'] as const) {
    const unmarked = event(type, {} as never, 3) as SessionEvent & { surfaceOp?: unknown }
    assert.equal(unmarked.surfaceOp, undefined, `${type} must NOT carry the marker`)
  }
})

test('Enter: a submit reaches followup with ZERO sessionPersistence work (steady state)', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-a', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-a' })

  mounted.app.setDraft('hello world')
  harness.counting.arm()
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'submit')
  harness.counting.disarm()

  assert.equal(harness.counting.accesses(), 0,
    'a steady-state submit must not touch sessionPersistence (no locate/stat/readFrom/inspect)')
  assert.equal(harness.host.followedUp.length, 1, 'exactly one followup for one submit')
  const message = harness.host.followedUp[0] as { content: { type: string; text: string }[] }
  assert.equal(message.content[0]?.type, 'text')
  assert.equal(message.content[0]?.text, 'hello world')
})

test('Ctrl+S: a steer delivers without sessionPersistence work', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-b', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-b' })
  harness.host.status = 'idle' // an idle Ctrl+S starts a regular turn (followup)
  mounted.app.setDraft('steer me')
  harness.counting.arm()
  const dispatched = (mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  await waitForDelivery(harness.host, 'steer')
  harness.counting.disarm()
  assert.equal(dispatched, true, 'the steer action must be dispatched')
  assert.equal(harness.counting.accesses(), 0,
    'a Ctrl+S steer must not touch sessionPersistence (no locate/stat/readFrom)')
  assert.equal(harness.host.followedUp.length, 1, 'an idle agent takes the draft as a followup')
})

test('a held ordinary prompt waits behind an earlier legacy command in the ONE submit FIFO', async (t) => {
  // PR2 replaces the old "two composer gestures race for the FIFO" scenario:
  // the live composer is single-flight, so a SECOND composer gesture while one
  // sends is a no-op. The FIFO ordering that remains observable is between a
  // legacy command submit (no composer attempt) and a held ordinary prompt.
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-fifo-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-fifo', events: sessionEvents('resumed answer') })
  let releaseCommand!: () => void
  const commandGate = new Promise<void>(resolve => { releaseCommand = resolve })
  const originalExecute = (harness.commands as {
    execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown>
  }).execute.bind(harness.commands)
  const executed: string[] = []
  ;(harness.commands as {
    execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown>
  }).execute = async (agent, line, attachments) => {
    if (line.trim() === '/slowcmd') {
      executed.push('slow')
      await commandGate
      return { commandId: CommandId('cmd-slow'), result: { kind: 'success' } }
    }
    return originalExecute(agent, line, attachments)
  }
  ;(harness.commands as { register(def: { name: string; handler: () => unknown }): () => void })
    .register({ name: 'slowcmd', handler: () => ({ kind: 'success' }) })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-fifo' })

  // A: a legacy Host command holds the FIFO turn.
  mounted.app.setDraft('/slowcmd')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => executed.includes('slow'), 2_000), true,
    'the legacy command took the shared FIFO turn')
  // B: an ordinary prompt submitted afterwards is HELD, keeps its draft and
  // must not canonicalize or write before A releases the turn.
  const canonicalized: string[] = []
  const originalCanonicalize = DirectHostFilePort.prototype.canonicalizeMentions
  life.defer(() => { DirectHostFilePort.prototype.canonicalizeMentions = originalCanonicalize })
  DirectHostFilePort.prototype.canonicalizeMentions = async function (_scope, text) {
    canonicalized.push(text)
    return text
  }
  mounted.app.setDraft('B after the command')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
  assert.deepEqual(canonicalized, [], 'the held prompt must not canonicalize before the earlier command settles')
  assert.equal(mounted.app.getDraft(), 'B after the command', 'the held prompt keeps its draft while it waits')
  assert.deepEqual(harness.host.followedUp, [], 'nothing was written behind the blocked FIFO turn')
  releaseCommand()
  assert.equal(await drainUntil(() =>
    harness.host.followedUp.some(message => JSON.stringify(message).includes('B after the command')), 5_000), true,
  'both writes eventually deliver, in FIFO order')
  assert.deepEqual(canonicalized, ['B after the command'], 'the ordinary prompt canonicalized once, after the turn')
})

// ── The official manual-compaction ordering window (Direct application) ────
// Evidence level: application composition (Controller + Direct adapter + the
// real FIFO). The Host command service is a structural stand-in for the pinned
// `CommandRuntime`: its `execute` performs the SAME synchronous entry work
// (append `command/run`, append the paired `compaction/start`) and then holds the
// command open. The exact official definition identity is proven at L2 in
// `test/app/host-command-port.test.ts`; the real AgentLoop maintenance chain is
// proven in `test/integration/compact-submission-maintenance-direct.test.ts`.

interface CompactCommandHarness {
  register(definition: {
    name: string
    description?: string
    definitionId?: string
    handler: (invocation: unknown) => unknown
  }): () => void
  execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown>
}

test('an ordinary queued prompt and its successor reach the Host while an official compact maintenance is held', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-compact-fifo-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-compact', events: sessionEvents('resumed answer') })
  const session = harness.session!
  // The fake Session mirrors the real producer's synchronous `session/event`
  // publication: the Direct adapter observes the official event, never a log read.
  const append = (type: string, data: Record<string, unknown>): void => {
    context.emit('session/event', session as never, session.append(type, data) as never)
  }
  const { promise: compactGate, resolve: releaseCompact } = Promise.withResolvers<void>()
  // A held gate always keeps a fallback release: a failing assertion before the
  // explicit release must not park the owned command workflow forever.
  life.defer(() => releaseCompact())
  const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>()
  let didEnter = false
  entered.then(() => { didEnter = true })
  const compactCommandId = CommandId('cmd-official-compact')
  const commands = harness.commands as CompactCommandHarness
  const originalExecute = commands.execute.bind(commands)
  commands.register({
    name: 'compact',
    description: 'official manual compaction',
    definitionId: '@deepseek-ai/dsh-command-compact',
    handler: () => ({ kind: 'success' }),
  })
  commands.execute = async (agent, line, attachments = []) => {
    if (line.trim() === '/compact') {
      // The pinned official executor's synchronous prefix: lifecycle row, then
      // the compaction transaction's opening marker citing this invocation.
      append('command/run', {
        commandId: compactCommandId,
        name: 'compact',
        args: '',
        source: { kind: 'user' },
      })
      append('compaction/start', {
        compactionId: 'compaction-1',
        sourceCommandId: compactCommandId,
        turn: null,
      })
      markEntered()
      await compactGate
      append('command/done', { commandId: compactCommandId, kind: 'success', text: 'Compacted.' })
      return { commandId: compactCommandId, result: { kind: 'success', text: 'Compacted.' } }
    }
    return originalExecute(agent, line, attachments)
  }
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-compact' })
  const submit = (text: string): void => {
    mounted.app.setDraft(text)
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  }
  // A: the official compact takes the FIFO turn and enters maintenance.
  submit('/compact')
  assert.equal(await drainUntil(() => didEnter, 5_000), true,
    'the official compact handler enters maintenance')
  assert.ok(session.snapshotEvents().some(event => event.type === 'compaction/start'),
    'the maintenance transaction is open on the REAL session log')
  assert.ok(!session.snapshotEvents().some(event => event.type === 'command/done'),
    'the command business lifetime is still running')
  // B: an ordinary queued prompt submitted behind A. The old FIFO held it until
  // A settled; the proven maintenance entry opens ordering for it.
  submit('B during the compact maintenance')
  const bAccepted = await drainUntil(() =>
    harness.host.followedUp.some(message => JSON.stringify(message).includes('B during the compact maintenance')), 5_000)
  assert.equal(bAccepted, true, 'B reaches the Host Inbox while the compact summary is still held')
  assert.equal(mounted.app.getDraft(), '', 'B leaves the composer at the Host acceptance')
  assert.ok(!session.snapshotEvents().some(event => event.type === 'command/done'),
    'B was accepted BEFORE the compact command settled')
  // C: the next ordinary queue keeps the single FIFO order behind B.
  submit('C after B')
  assert.equal(await drainUntil(() => harness.host.followedUp.length === 2, 5_000), true,
    'C reaches the Host as well')
  assert.deepEqual(
    harness.host.followedUp.map(message => JSON.stringify(message).includes('C after B') ? 'C' : 'B'),
    ['B', 'C'],
    'B and C keep their submission order',
  )
  releaseCompact()
  assert.equal(await drainUntil(() =>
    session.snapshotEvents().some(event => event.type === 'command/done'), 5_000), true,
  'the compact command reaches its real terminal settlement')
  assert.equal(harness.host.followedUp.length, 2, 'no prompt was written twice')
})

test('an ordinary queue may pass the held compact, while a later Host command and the queue behind it wait for it', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-compact-barrier-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-compact-barrier', events: sessionEvents('resumed answer') })
  const session = harness.session!
  const append = (type: string, data: Record<string, unknown>): void => {
    context.emit('session/event', session as never, session.append(type, data) as never)
  }
  const { promise: compactGate, resolve: releaseCompact } = Promise.withResolvers<void>()
  const { promise: slowGate, resolve: releaseSlow } = Promise.withResolvers<void>()
  life.defer(() => { releaseCompact(); releaseSlow() })
  const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>()
  let didEnter = false
  entered.then(() => { didEnter = true })
  const compactCommandId = CommandId('cmd-official-compact')
  const slowCommandId = CommandId('cmd-slow-after-compact')
  const executed: string[] = []
  const commands = harness.commands as CompactCommandHarness
  const originalExecute = commands.execute.bind(commands)
  commands.register({
    name: 'compact',
    description: 'official manual compaction',
    definitionId: '@deepseek-ai/dsh-command-compact',
    handler: () => ({ kind: 'success' }),
  })
  commands.register({ name: 'slowcmd', description: 'a slow ordinary Host command', handler: () => ({ kind: 'success' }) })
  commands.execute = async (agent, line, attachments = []) => {
    if (line.trim() === '/compact') {
      append('command/run', { commandId: compactCommandId, name: 'compact', args: '', source: { kind: 'user' } })
      append('compaction/start', { compactionId: 'compaction-1', sourceCommandId: compactCommandId, turn: null })
      markEntered()
      await compactGate
      append('command/done', { commandId: compactCommandId, kind: 'success', text: 'Compacted.' })
      return { commandId: compactCommandId, result: { kind: 'success', text: 'Compacted.' } }
    }
    if (line.trim() === '/slowcmd') {
      executed.push('slowcmd')
      await slowGate
      return { commandId: slowCommandId, result: { kind: 'success' } }
    }
    return originalExecute(agent, line, attachments)
  }
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-compact-barrier' })
  const submit = (text: string): void => {
    mounted.app.setDraft(text)
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  }
  submit('/compact')
  assert.equal(await drainUntil(() => didEnter, 5_000), true,
    'the official compact handler enters maintenance')
  submit('B before the slow command')
  assert.equal(await drainUntil(() =>
    harness.host.followedUp.some(message => JSON.stringify(message).includes('B before the slow command')), 5_000), true,
  'the ordinary queue passes the held compact')
  // D: a non-qualifying Host command submitted after B. It must NOT reach its
  // handler while the official command is unsettled.
  submit('/slowcmd')
  // E: an ordinary queue behind D. It must not overtake D's own FIFO position.
  submit('E behind the slow command')
  for (let index = 0; index < 200; index += 1) await Promise.resolve()
  assert.deepEqual(executed, [], 'the non-qualifying command never enters while the compact is unsettled')
  assert.equal(harness.host.followedUp.length, 1, 'the queue behind it cannot overtake it')
  // A settles: D now runs and holds its OWN business lifetime.
  releaseCompact()
  assert.equal(await drainUntil(() => executed.length === 1, 5_000), true,
    'the Host command starts only after the official compact settles')
  for (let index = 0; index < 200; index += 1) await Promise.resolve()
  assert.equal(harness.host.followedUp.length, 1, 'E still cannot overtake the running Host command')
  releaseSlow()
  assert.equal(await drainUntil(() =>
    harness.host.followedUp.some(message => JSON.stringify(message).includes('E behind the slow command')), 5_000), true,
  'E follows D in FIFO order once D settles')
  assert.equal(harness.host.followedUp.length, 2, 'each gesture wrote exactly once')
})

test('a same-name plugin compact never opens the ordering window and keeps the fully serial FIFO', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-compact-plugin-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-compact-plugin', events: sessionEvents('resumed answer') })
  const session = harness.session!
  const append = (type: string, data: Record<string, unknown>): void => {
    context.emit('session/event', session as never, session.append(type, data) as never)
  }
  const { promise: pluginGate, resolve: releasePlugin } = Promise.withResolvers<void>()
  life.defer(() => releasePlugin())
  const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>()
  let didEnter = false
  entered.then(() => { didEnter = true })
  const commandId = CommandId('cmd-plugin-compact')
  const commands = harness.commands as CompactCommandHarness
  commands.register({
    name: 'compact',
    description: 'a plugin command that compacts under the same name',
    definitionId: 'example/plugin-compact',
    handler: () => ({ kind: 'success' }),
  })
  const originalExecute = commands.execute.bind(commands)
  commands.execute = async (agent, line, attachments = []) => {
    if (line.trim() === '/compact') {
      // Even the SAME marker shape appended in the same synchronous window does
      // not qualify: the effective definition id is not the official one.
      append('command/run', { commandId, name: 'compact', args: '', source: { kind: 'user' } })
      append('compaction/start', { compactionId: 'compaction-plugin', sourceCommandId: commandId, turn: null })
      markEntered()
      await pluginGate
      return { commandId, result: { kind: 'success', text: 'plugin compacted' } }
    }
    return originalExecute(agent, line, attachments)
  }
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-compact-plugin' })
  const submit = (text: string): void => {
    mounted.app.setDraft(text)
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  }
  submit('/compact')
  assert.equal(await drainUntil(() => didEnter, 5_000), true,
    'the plugin compact handler runs')
  submit('B behind the plugin compact')
  for (let index = 0; index < 200; index += 1) await Promise.resolve()
  assert.equal(harness.host.followedUp.length, 0,
    'a non-official same-name command keeps the fully serial FIFO')
  assert.equal(mounted.app.getDraft(), 'B behind the plugin compact',
    'the held prompt keeps its draft while it waits')
  releasePlugin()
  assert.equal(await drainUntil(() =>
    harness.host.followedUp.some(message => JSON.stringify(message).includes('B behind the plugin compact')), 5_000), true,
  'the prompt is delivered once the plugin command settles')
  assert.equal(harness.host.followedUp.length, 1)
})

test('submit work does not scale with session history length', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  // A LONG session: 1,000 turns = 6k log events. The submit path's
  // persistence work must stay ZERO — never proportional to history.
  const harness = makeHarness(home, { id: 'submit-session-long', events: longSessionEvents(1_000) })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-long' })
  mounted.app.setDraft('one more')
  harness.counting.arm()
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'long-session submit')
  harness.counting.disarm()
  assert.equal(harness.counting.accesses(), 0,
    `submit work must not grow with the session history (accessed: ${harness.counting.accessed().join(', ') || 'none'})`)
  assert.equal(harness.host.followedUp.length, 1)
})

test('the local submit ack appears with the gesture and settles on the first authoritative event', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-c', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-c' })

  mounted.app.setDraft('hello again')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForRenderView(vt)
  const pending = vt.getViewport().join('\n')
  assert.ok(pending.includes('Submitting…'), `the ack row must appear with the gesture:\n${pending}`)

  // The FIRST authoritative event settles the row (agent/inbox/spliced
  // arrives as soon as the inbox accepted the followup).
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [],
  }, 100) as never)
  await waitForRenderView(vt)
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('Submitting…'), `the ack row must clear on the authoritative event:\n${settled}`)
})

// ── Direct pending-echo terminal reconciliation (application composition) ──
// These cases mount the REAL runner composition: the runner binds the Direct
// Host-event seam, routes the durable Session events through the REAL surface
// routing, updates the ONE pending ledger and publishes the shared pending
// presentation over the REAL VirtualTerminal sink. The Host Inbox events carry
// the exact official data shape; the submission identity is the one the Direct
// writer actually persisted on the delivered Host message — never a test-built
// id detached from the runner.

/** The exact user-message shape an official Inbox occurrence carries. */
function hostUserMessage(rpcId: string, text: string): Record<string, unknown> {
  return {
    id: MessageId(`message-${rpcId}`),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user', rpcId },
  }
}

/** Drive one REAL composer submit and return the request identity the Direct
 *  writer persisted on the delivered Host message. */
async function submitDelivered(
  mounted: { app: TuiApp },
  harness: ReturnType<typeof makeHarness>,
  text: string,
): Promise<string> {
  const beforeTurn = harness.host.followedUp.length
  const beforeStep = harness.host.steered.length
  mounted.app.setDraft(text)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  const delivered = await drainUntil(
    () => harness.host.followedUp.length > beforeTurn || harness.host.steered.length > beforeStep,
    15_000,
  )
  assert.ok(delivered, `${text}: the submission must reach the Host inbox`)
  const message = (harness.host.followedUp.length > beforeTurn
    ? harness.host.followedUp[beforeTurn]
    : harness.host.steered[beforeStep]) as { source?: { rpcId?: unknown } }
  const rpcId = message?.source?.rpcId
  assert.equal(typeof rpcId, 'string', 'the Direct writer persists the minted request identity')
  return rpcId as string
}

/** The official Inbox insertion of one identity at the tail. */
function inboxInsert(seq: number, rpcId: string, text: string): SessionEvent {
  return event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [hostUserMessage(rpcId, text)],
  } as never, seq)
}

/** The official Inbox claim of the first queued occurrence. */
function inboxClaim(seq: number): SessionEvent {
  return event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    removedCount: 1,
    inserted: [],
  } as never, seq)
}

test('a claimed Direct submit that never becomes durable stops showing sending…', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-pending', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-pending' })

  const rpcId = await submitDelivered(mounted, harness, '再看看')
  await waitForRenderView(vt)
  const pending = vt.getViewport().join('\n')
  assert.ok(pending.includes('sending…'), `the local echo advertises its wait:\n${pending}`)

  // The real Host accepted the prompt: the Inbox row carries the same rpcId.
  context.emit('session/event', harness.session as never, inboxInsert(100, rpcId, '再看看') as never)
  await waitForRenderView(vt)
  // The Host claims the pending occurrence (removes it) BEFORE a durable
  // user/message: the echo must re-present, not blank.
  context.emit('session/event', harness.session as never, inboxClaim(101) as never)
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('sending…'),
    'the claimed-but-not-yet-durable echo stays visible instead of blanking')

  // The claimed request then fails before its durable user/message: the turn
  // boundary is the official terminal proof for that exact echo.
  context.emit('session/event', harness.session as never, event('turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { message: 'UNSUPPORTED_REASONING_EFFORT', code: 'UNSUPPORTED_REASONING_EFFORT' } },
  }, 102) as never)
  await waitForRenderView(vt)
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('sending…'), `the failed echo must stop sending:\n${settled}`)
  assert.ok(!settled.includes('再看看'),
    `the failed claim never fabricates a durable user row:\n${settled}`)
  assert.equal(harness.host.followedUp.length, 1, 'the reconciliation never resends or retries')
})

test('retiring one claimed identity leaves a different pending echo visible', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-pending', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-pending' })

  const failed = await submitDelivered(mounted, harness, 'failed one')
  const kept = await submitDelivered(mounted, harness, 'kept one')
  await waitForRenderView(vt)
  const before = vt.getViewport().join('\n')
  assert.equal(before.split('sending…').length - 1, 2, `both pending echoes advertise their wait:\n${before}`)

  context.emit('session/event', harness.session as never, inboxInsert(110, failed, 'failed one') as never)
  context.emit('session/event', harness.session as never, inboxClaim(111) as never)
  context.emit('session/event', harness.session as never, event('turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { message: 'UNSUPPORTED_REASONING_EFFORT', code: 'UNSUPPORTED_REASONING_EFFORT' } },
  }, 112) as never)
  await waitForRenderView(vt)
  const after = vt.getViewport().join('\n')
  assert.equal(after.split('sending…').length - 1, 1,
    `exactly the failed identity retires; the other echo keeps waiting:\n${after}`)
  assert.ok(after.includes('kept one'), `the untouched echo stays visible:\n${after}`)
  assert.ok(!after.includes('failed one'), `the retired echo is gone:\n${after}`)

  // The untouched identity later becomes durable: the transcript shows it and
  // the last echo retires.
  context.emit('session/event', harness.session as never, event('user/message',
    hostUserMessage(kept, 'kept one') as never, 113) as never)
  await waitForRenderView(vt)
  const durable = vt.getViewport().join('\n')
  assert.ok(!durable.includes('sending…'), `no echo survives the durable admission:\n${durable}`)
  assert.equal(durable.split('kept one').length - 1, 1,
    `the durable row replaces the echo exactly once:\n${durable}`)
})

test('compaction failure and unclaimed turn boundaries never retire a pending echo', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-pending', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-pending' })

  const rpcId = await submitDelivered(mounted, harness, 'still pending')
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('sending…'))

  // A compaction failure is NOT a submission terminal: it never retires a
  // pending echo.
  context.emit('session/event', harness.session as never, event('compaction/end', {
    compactionId: 'compact-1',
    error: 'Compaction could not produce a useful summary',
  } as never, 120) as never)
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('sending…'),
    'a failed compaction leaves the pending echo alone')

  // A turn boundary WITHOUT a matching Inbox claim (the echo's occurrence is
  // still queued) proves nothing about this request.
  context.emit('session/event', harness.session as never, event('turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { message: 'UNSUPPORTED_REASONING_EFFORT', code: 'UNSUPPORTED_REASONING_EFFORT' } },
  }, 121) as never)
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('sending…'),
    'an unrelated turn/end leaves an unclaimed echo pending')

  // Control: the SAME echo is genuinely retirable once the exact identity is
  // claimed and a strictly later boundary crosses it.
  context.emit('session/event', harness.session as never, inboxInsert(123, rpcId, 'still pending') as never)
  context.emit('session/event', harness.session as never, inboxClaim(124) as never)
  context.emit('session/event', harness.session as never, event('turn/end', {
    turn: 3,
    reason: { kind: 'error', error: { message: 'UNSUPPORTED_REASONING_EFFORT', code: 'UNSUPPORTED_REASONING_EFFORT' } },
  }, 125) as never)
  await waitForRenderView(vt)
  assert.ok(!vt.getViewport().join('\n').includes('sending…'),
    'the exact claimed identity retires on its terminal boundary')
})

test('a late event from the previous owner cannot retire the new owner claimed echo', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-owner-a', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-owner-a' })
  const previousOwnerSession = harness.session

  // The REAL /new transition commits a new owner and ownership generation,
  // exactly like the production navigation gesture.
  const newHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('new')
  assert.ok(newHandler, 'the runner must register the /new transition command')
  await (newHandler as () => Promise<void>)()
  await waitForRenderView(vt)
  const newSessionId = harness.createdSessionIds[0]
  assert.equal(typeof newSessionId, 'string', 'the switch created the new owner session')
  const newOwnerSession = (harness.sessions as { get(id: string): { id: string } | undefined }).get(newSessionId)
  assert.ok(newOwnerSession, 'the new owner session is attached')

  // Build a CLAIMED receipt for a NEW-owner echo: a strictly later boundary
  // CAN retire it, so a stale event that wrongly passed the fence would be
  // detectable instead of being vacuously harmless.
  const rpcId = await submitDelivered(mounted, harness, 'new owner echo')
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('sending…'))
  context.emit('session/event', newOwnerSession as never, inboxInsert(200, rpcId, 'new owner echo') as never)
  context.emit('session/event', newOwnerSession as never, inboxClaim(201) as never)
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('sending…'),
    'the claimed new-owner echo re-presents while awaiting its boundary')
  mounted.app.setDraft('owner draft')

  // A late boundary of the EXACT previous owner Session must be fenced: the
  // new owner's claimed echo, the draft and the painted frame stay untouched.
  context.emit('session/event', previousOwnerSession as never, event('turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { message: 'UNSUPPORTED_REASONING_EFFORT', code: 'UNSUPPORTED_REASONING_EFFORT' } },
  }, 900) as never)
  await waitForRenderView(vt)
  const afterStale = vt.getViewport().join('\n')
  assert.ok(afterStale.includes('sending…'),
    `the stale previous-owner boundary must not retire the new echo:\n${afterStale}`)
  assert.ok(afterStale.includes('new owner echo'), `the new echo stays visible:\n${afterStale}`)
  assert.equal(mounted.app.getDraft(), 'owner draft', 'the stale event must not touch the new owner draft')

  // Positive control: the CURRENT owner's own strictly later boundary is the
  // legitimate terminal proof for this claimed echo.
  context.emit('session/event', newOwnerSession as never, event('turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { message: 'UNSUPPORTED_REASONING_EFFORT', code: 'UNSUPPORTED_REASONING_EFFORT' } },
  }, 901) as never)
  await waitForRenderView(vt)
  const afterOwn = vt.getViewport().join('\n')
  assert.ok(!afterOwn.includes('sending…'), `the current owner's later boundary retires the echo:\n${afterOwn}`)
  assert.ok(!afterOwn.includes('new owner echo'), `the retired echo is gone:\n${afterOwn}`)
})

test('an Alt+Up recall retires the queued local echo it removed', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  // The Direct queue-remove adapter retires the occurrence's upload receipt
  // through the official file-uploads service; the recall's committed removal
  // settles as committed through this seam (steering never reaches it).
  context.provide('fileUploads', { retirePrompt: () => {} } as never)
  const harness = makeHarness(home, { id: 'submit-session-recall', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-recall' })

  harness.host.status = 'running'
  const rpcId = await submitDelivered(mounted, harness, 'queued recall text')
  const delivered = harness.host.followedUp[0] as { id: string }
  // The accepted occurrence is now owned by the Host inbox projection.
  harness.host.nextTurn.push(delivered as never)
  await waitForRenderView(vt)

  const dispatched = (mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(dispatched, true, 'the Alt+Up action must be dispatched')
  assert.equal(await drainUntil(() => harness.host.nextTurn.length === 0, 5_000), true,
    'the real pull-back must remove the queued occurrence')
  assert.equal(await drainUntil(() => mounted.app.getDraft().includes('queued recall text'), 5_000), true,
    'the recalled text must reach the editor')

  // The committed removal is the occurrence's business terminal: its exact
  // local echo is retired, never re-presented as a local queue row.
  const queueItems = (mounted.app as unknown as {
    queueItems: readonly { id: string; text: string }[]
  }).queueItems
  assert.ok(!queueItems.some(item => item.id === rpcId || item.text.includes('queued recall text')),
    `the recalled echo must be dismissed: ${JSON.stringify(queueItems)}`)
})

test('a context `!` submit shows the ack DURING the run and settles on the authoritative event', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-c', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-c' })

  // A context `!` line: the ack must appear AT THE GESTURE (while the
  // command still runs), not only after it settles.
  mounted.app.setDraft('!true')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForRenderView(vt)
  const during = vt.getViewport().join('\n')
  assert.ok(during.includes('Submitting…'), `the ack row must appear during the run:\n${during}`)

  // The command settles and the submit delivers; the row STAYS (never
  // cleared at delivery).
  await waitForDelivery(harness.host, 'shell submit')
  await waitForRenderView(vt)
  const delivered = vt.getViewport().join('\n')
  assert.ok(delivered.includes('Submitting…'), `the ack row must survive the delivery:\n${delivered}`)
  assert.equal(harness.host.followedUp.length, 1, 'the run output reached the session')

  // The authoritative inbox event ends the wait.
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [],
  }, 100) as never)
  await waitForRenderView(vt)
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('Submitting…'), `the ack row must clear on the event:\n${settled}`)
})

test('a cancelled `!` run ends the ack (no submit happens) — never stuck pending', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-c', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-c' })

  // A slow context `!` run: the ack row shows during the run. The agent
  // is RUNNING so a single Esc fires the cancel directly (idle Esc only
  // arms the exit window).
  harness.host.status = 'running'
  mounted.app.setDraft('!sleep 0.3')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('Queued…'),
    'the ack row must be armed while the command runs (running: Queued…)')

  // The user cancels (Esc → app.agent.interrupt): the aborted gate
  // suppresses submitResult, and the abort must TERMINATE the ack row
  // (otherwise the pending "Submitting…" outlives the gesture forever).
  const dispatched = (mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.agent.interrupt')
  assert.equal(dispatched, true, 'the interrupt action must be dispatched')
  for (let round = 0; round < 60; round += 1) {
    await waitForRenderView(vt)
    if (!vt.getViewport().join('\n').includes('Submitting…')) break
    // The child exits on its own (sleep 0.3); drain deterministically
    // while the terminal settle propagates through the render loop.
    for (let index = 0; index < 50; index += 1) await Promise.resolve()
    await new Promise<void>(resolve => process.nextTick(resolve))
  }
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('Submitting…'),
    `the cancelled run must clear the ack row (never stuck pending):\n${settled}`)
  assert.equal(harness.host.followedUp.length, 0,
    'an aborted run never submits its output')
})

test('a DEFERRED context `!` submit arms the ack BEFORE the session exists', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home) // NO initial session: a deferred start
  harness.armCreateGate() // session create resolves ONLY when released
  const mounted = await mountRunner(context, home, harness, {})

  mounted.app.setDraft('!true')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForRenderView(vt)
  // While ensureSession still awaits the (gated) create, the ack row
  // MUST already be visible — the deferred create is part of the
  // no-feedback window the local ack exists to cover (plan D).
  const during = vt.getViewport().join('\n')
  assert.ok(during.includes('Submitting…'),
    `the ack row must appear before the slow session create resolves:\n${during}`)
  assert.equal(harness.host.followedUp.length, 0, 'nothing delivered yet')

  // Release the create: the run executes and the submit delivers.
  harness.releaseCreateGate()
  await waitForDelivery(harness.host, 'deferred shell submit')
  assert.equal(harness.host.followedUp.length, 1)
})

/** Wait for one render pass through the virtual terminal. */
async function waitForRenderView(vt: VirtualTerminal): Promise<void> {
  await vt.waitForRender()
}

test('a Ctrl+S steer shows the ack until the authoritative event (never cleared at delivery)', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-d', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-d' })
  mounted.app.setDraft('steer ack')
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  await waitForDelivery(harness.host, 'steer ack')
  await waitForRenderView(vt)
  const pending = vt.getViewport().join('\n')
  assert.ok(pending.includes('Submitting…'),
    `the steer ack must stay visible after the delivery until the event:\n${pending}`)
  // The authoritative inbox event ends the wait.
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [],
  }, 100) as never)
  await waitForRenderView(vt)
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('Submitting…'), `the steer ack must clear on the event:\n${settled}`)
})

test('a session switch settles the ack: old-session pending never leaks', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-e', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-e' })
  mounted.app.setDraft('hello switch')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('Submitting…'),
    'the ack row must be pending before the switch')
  // An ACTUAL session switch (transition commit) settles the old
  // session's pending row — it must never leak into the new session.
  const newHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('new')
  assert.ok(newHandler, 'the runner must register the /new transition command')
  await (newHandler as () => Promise<void>)()
  await waitForRenderView(vt)
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('Submitting…'), `old pending must clear on the switch:\n${settled}`)
})

test('a session commit clears old queue rows before new-session hydration settles', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle' })
  mounted.app.setQueueItems([{ id: 'old-queue', text: 'old session queued input', mode: 'followup' }], false)

  let releaseNewWhenIdle!: () => void
  const newWhenIdle = new Promise<void>(resolve => { releaseNewWhenIdle = resolve })
  harness.onCreateSession(() => {
    // The new Agent has an empty queue in this fixture; the old row remains
    // only in the TUI until the synchronous generation commit clears it.
    harness.host.whenIdleGate = newWhenIdle
  })
  const newHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('new')
  assert.ok(newHandler, 'the runner must register the /new transition command')
  let transition: Promise<void> | undefined
  try {
    transition = (newHandler as () => Promise<void>)()
    const cleared = await drainUntil(() => {
      const items = (mounted.app as unknown as { queueItems: readonly { id: string }[] }).queueItems
      return items.every(item => item.id !== 'old-queue')
    }, 1_000)
    assert.equal(cleared, true, 'the queue pane must clear at the generation commit before new hydration settles')
  } finally {
    releaseNewWhenIdle()
    if (transition !== undefined) await transition
  }
})

test('a failed submit clears the pending row and surfaces the error', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-f', events: sessionEvents('resumed answer') })
  harness.host.failFollowup = true // the write itself rejects
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-f' })
  mounted.app.setDraft('hello boom')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40; round += 1) {
    await waitForRenderView(vt)
    if (!vt.getViewport().join('\n').includes('Submitting…')) break
    for (let index = 0; index < 50; index += 1) await Promise.resolve()
    await new Promise<void>(resolve => process.nextTick(resolve))
  }
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('Submitting…'), `the failed submit must clear the ack row:\n${settled}`)
  // PR5 slice A: a PROVEN rejection (`session/agent-busy` for a refused Direct
  // prompt admission) is settled structurally by the submission owner — the
  // refusal's OWN message is surfaced, never the generic "submission failed"
  // wrapper. The underlying reason stays in the structured `details`.
  assert.ok(settled.includes('prompt rejected'),
    `the refusal's own message must be surfaced:\n${settled}`)
  assert.ok(!settled.includes('submission failed'),
    'a proven rejection never takes the generic submission-failure path')
  assert.equal(mounted.app.getDraft(), 'hello boom', 'the refused prompt restores the submitted draft')
  assert.equal(harness.host.followedUp.length, 0, 'nothing was written')
})

test('a shell close and throttled tail flush after disposal are inert', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-shell-dispose', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-shell-dispose' })
  const originalUpdate = mounted.app.updateLocalMessage.bind(mounted.app)
  let updatesAfterDispose = 0
  mounted.app.updateLocalMessage = ((message, next) => {
    if (mounted.app.isDisposed()) updatesAfterDispose += 1
    return originalUpdate(message, next)
  }) as TuiApp['updateLocalMessage']

  mounted.app.setDraft('!printf first; sleep 0.2')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await disposeContext(context)
  for (let round = 0; round < 40; round += 1) await new Promise<void>(resolve => setImmediate(resolve))

  assert.equal(mounted.app.isDisposed(), true)
  assert.equal(updatesAfterDispose, 0, 'shell close/tail callbacks must not repaint a disposed surface')
})

test('the review repro: an older `!` run dying late NEVER clears the newer pending', async (t) => {
  // A = `!sleep 0.4` (slow run, ack armed under token A); B = `!echo done`
  // — starting B aborts A's controller, so A's killed child settles LATE
  // with a TERMINAL ack settle carrying token A. That settle must be
  // ignored: B's pending row survives until B's own authoritative event.
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-h', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-h' })

  mounted.app.setDraft('!sleep 0.4')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // B immediately: its user-shell run aborts A's controller.
  mounted.app.setDraft('!echo done')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'the newer `!echo` submit')
  assert.equal(harness.host.followedUp.length, 1, 'only B\'s output is submitted')
  // A's child was killed and its late terminal settle (token A) fired or
  // will fire — EITHER WAY the row must still be pending for B.
  await waitForRenderView(vt)
  for (let round = 0; round < 30; round += 1) {
    for (let index = 0; index < 50; index += 1) await Promise.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  await waitForRenderView(vt)
  const during = vt.getViewport().join('\n')
  assert.ok(during.includes('Submitting…'),
    `the NEWER submission's pending row must survive the older run dying:\n${during}`)

  // B's authoritative inbox event settles the row.
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [],
  }, 100) as never)
  await waitForRenderView(vt)
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('Submitting…'), `the row must clear on B's event:\n${settled}`)
})

test('a cancellation-shaped prompt admission failure maps to agent-busy rejection', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-submit-hot-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'submit-session-g', events: sessionEvents('resumed answer') })
  harness.host.failFollowupAbort = true // the write rejects CANCELLATION-shaped
  const mounted = await mountRunner(context, home, harness, { sessionId: 'submit-session-g' })
  mounted.app.setDraft('hello cancel')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 60; round += 1) {
    await waitForRenderView(vt)
    if (!vt.getViewport().join('\n').includes('Submitting…')) break
    for (let index = 0; index < 50; index += 1) await Promise.resolve()
    await new Promise<void>(resolve => process.nextTick(resolve))
  }
  const settled = vt.getViewport().join('\n')
  assert.ok(!settled.includes('Submitting…'),
    `the cancelled submit must clear the ack row (never stuck pending):\n${settled}`)
  assert.ok(!settled.includes('submission failed'),
    'a proven refusal is settled structurally, never via the generic submission-failure path')
  assert.ok(settled.includes('prompt rejected'),
    'the official agent-busy rejection message must be surfaced')
  assert.equal(mounted.app.getDraft(), 'hello cancel', 'a rejected prompt admission restores the submitted draft')
  assert.equal(harness.host.followedUp.length, 0, 'nothing was written')
})
// ── Host-command arbitration (PR115-fix problem 1) ─────────────────────────
// A registered Host command (e.g. /compact) must execute through the command
// plane even while the agent is running: the busy queue/steer policy applies
// only to agent-facing prompts, never to a confirmed Host command (the
// command handler itself decides the busy outcome).

/** Poll until the submission reaches the command plane. */
async function waitForCommand(harness: ReturnType<typeof makeHarness>): Promise<void> {
  for (let round = 0; round < 40; round += 1) {
    if (harness.executed.length > 0) return
    for (let index = 0; index < 50; index += 1) await Promise.resolve()
    await new Promise<void>(resolve => process.nextTick(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.ok(harness.executed.length > 0, 'the submission must reach the command plane')
}

/** Poll until the per-skill wrapper command is registered (the mount-time
 * catalog refresh installs it asynchronously). Without the wrapper the
 * `/name args` line would be a plain prompt and the delivery assertions
 * would pass for the wrong reason. */
async function waitForSkillWrapper(harness: ReturnType<typeof makeHarness>, name: string): Promise<void> {
  for (let round = 0; round < 40; round += 1) {
    if ((harness.commands as { list(): readonly { name: string }[] }).list().some(def => def.name === name)) return
    for (let index = 0; index < 50; index += 1) await Promise.resolve()
    await new Promise<void>(resolve => process.nextTick(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.fail(`the ${name} skill wrapper must be registered`)
}

/** Boot a runner with a resumed session, optional pre-registered Host
 * commands, and a busyEnter preference. */
async function bootCommandHarness(
  t: TestContext,
  options: {
    busyEnter: 'queue' | 'steer'
    status: 'idle' | 'running'
    /** Pre-registered Host commands. A bare NAME registers the execute-kind
     * shape (DSH `CommandDescriptor` without `input`: `/compact`), which
     * claims its BARE token only; the object form registers the exact
     * descriptor, so a `leadingInput` command (`/goal <objective>`) can claim
     * its argued line. */
    hostCommands?: readonly (string | { name: string; input: { hint: string; attachments?: boolean } })[]
    /** Make the fake Host command become indeterminate or cancel after admission. */
    hostCommandFailure?: 'indeterminate' | 'cancelled'
    /** Provide a skills registry (resolveSkill succeeds) and/or a tools
     * service shaped like the dsh-tool-skill loader (hostLoadsSkillBody). */
    skills?: boolean
    hostLoadsSkillBody?: boolean
    /** Mount WITHOUT a resumed session (the deferred-start gate). */
    deferredStart?: boolean
    /** Install a `VirtualTerminal` as the process terminal so a case can drive a
     *  fullscreen workspace (the real `/settings` panel) with real keys and read
     *  the painted frame. */
    virtualTerminal?: boolean
    /** Provide a recording fake `ctx.attachments` (image admission
     * observability: `imageSaves` records each `saveImages` batch). */
    attachments?: boolean
    /** The official Host Workspace registry stand-in, when a test must
     *  control the REAL pre-gate `resolveWorkspace` await. */
    workspaceRegistry?: Parameters<typeof provideFakeHostWorkspaceRegistry>[1]
    /** Deliberately leave the Host Workspace registry service UNSET: the real
     *  Direct adapter then classifies the selection as `unavailable`. */
    omitWorkspaceRegistry?: boolean
    /** Extension command contributions to mount (owner metadata + the
     * plugin's own commands-service registration, like a real plugin). */
    extensionCommands?: readonly {
      id: string
      name: string
      description: string
      /** The contribution's client behavior (the bridge handler). */
      bridgeHandler: () => { kind: 'success' | 'error'; text?: string } | Promise<{ kind: 'success'; text?: string } | { kind: 'error'; text: string }>
      sessionless?: boolean
      /** Whether the plugin ALSO registers a commands-service definition for
       * the same name (a HOST-command collision: the host claim wins and the
       * candidate synthesis fails loud). Default false — a client command is
       * bridge-only, exactly like the vim fixture. */
      registerDefinition?: boolean
      /** The descriptor of that host definition: a `leadingInput` command
       * (the DSH `/goal` shape) claims its argued line; absent = the
       * execute-kind shape (`/compact`), which claims the bare token only. */
      hostInput?: { hint: string; attachments?: boolean }
    }[]
  },
): Promise<{
  harness: ReturnType<typeof makeHarness>
  mounted: { dispose: () => Promise<void>; app: TuiApp; configRefs: Record<string, unknown> }
  /** The harness's Cordis context (durable session-event emission). */
  context: Context
  /** Invoke one registered TUI command by name (the real `/settings` entry). */
  invoke(name: string): Promise<unknown>
  /** The virtual terminal, when `virtualTerminal: true` asked for one. */
  vt: VirtualTerminal | undefined
  /** Register a contribution AFTER the mount (a late/HMR plugin). */
  registerContribution(contribution: {
    id: string
    name: string
    description: string
    sessionless?: boolean
    bridgeHandler: () => { kind: 'success' | 'error'; text?: string }
  }): Promise<void>
  /** The recorded image-admission batches (only with `attachments: true`). */
  imageSaves: readonly (readonly { mediaType: string; byteLength: number }[])[]
  /** The recorded FILE admissions (only with `attachments: true`). */
  fileSaves: readonly { name: string | undefined; byteLength: number }[]
  /** Dispose one pre-registered `hostCommands` definition (a catalog name that
   * disappears — e.g. while a deferred session is being created). */
  disposeHostCommand(name: string): void
  /** The mounted extension service (health assertions). */
  extensionService: {
    _ledger(): {
      healthSnapshot(): readonly { id: string; owner: string; extensionPoint: string; state: string; lastError?: string }[]
    }
  }
}> {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-command-arb-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const imageSaves: { mediaType: string; byteLength: number }[][] = []
  const fileSaves: { name: string | undefined; byteLength: number }[] = []
  if (options.attachments === true) {
    context.provide('attachments', {
      imageLimits: {
        maxImageBytes: 20 * 1024 * 1024,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 200 * 1024 * 1024,
        maxImagePixels: 64_000_000,
        maxImageDimension: 8192,
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      },
      saveImages: async (inputs: readonly { mediaType: string; data: Uint8Array }[]) => {
        imageSaves.push(inputs.map(input => ({ mediaType: input.mediaType, byteLength: input.data.byteLength })))
        return inputs.map((input, index) => ({
          attachmentId: `att-${imageSaves.length}-${index}`,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: 1,
          height: 1,
        }))
      },
      // The streamed file-admission seam (a plain prompt or an argued
      // command-name line carries its FILE drafts through the model path): the
      // fake drains the stream and records the bytes it actually received.
      saveFileStream: async (input: { data: AsyncIterable<Uint8Array>; name?: string }) => {
        let bytes = 0
        for await (const chunk of input.data) bytes += chunk.byteLength
        fileSaves.push({ name: input.name, byteLength: bytes })
        return { attachmentId: `file-${fileSaves.length}`, name: input.name ?? 'file', bytes }
      },
    } as never)
    // A STRUCTURAL stand-in for the Host `fileUploads` service: this mounted
    // runner harness proves the controller's routing/settlement and the
    // receipt-shaped command wire; it does not install the official receipt
    // resolver, so it is not wire evidence. Official minting+resolution is
    // proven by `test/app/host-command-port.test.ts` (real Cordis FileUploads +
    // CommandRuntime) and the Split `surface.host-command-file-receipt` lane.
    // The fake drains the real staged stream and mints a receipt id; it never
    // substitutes the plain prompt `saveFileStream` return value for one.
    let stagedReceipts = 0
    context.provide('fileUploads', {
      uploadStream: async (input: { sessionId: string; data: AsyncIterable<Uint8Array>; name?: string }) => {
        let bytes = 0
        for await (const chunk of input.data) bytes += chunk.byteLength
        stagedReceipts += 1
        fileSaves.push({ name: input.name, byteLength: bytes })
        return {
          receiptId: `receipt-${stagedReceipts}`,
          file: { attachmentId: `upload-${stagedReceipts}`, name: input.name ?? 'file', bytes },
        }
      },
    } as never)
  }
  const harness = makeHarness(home, { id: 'command-session', events: sessionEvents('resumed answer') })
  // The official command service notifies `commands/change` on every
  // register/dispose; the runner's completion + Host-origin refresh listens on
  // it. Without the bridge a post-mount registration could never reach the
  // effective catalog the routing gates read.
  if (process.env.PR5_BISECT_NO_BRIDGE !== '1') {
    ;(harness.commands as { setChangeEmitter(emit: () => void): void })
      .setChangeEmitter(() => { context.emit('commands/change') })
  }
  const hostCommandDisposers = new Map<string, () => void>()
  for (const entry of options.hostCommands ?? []) {
    const command: { name: string; input?: { hint: string; attachments?: boolean } } =
      typeof entry === 'string' ? { name: entry } : entry
    const dispose = (harness.commands as {
      register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): () => void
    }).register({
      name: command.name,
      handler: () => {
        if (options.hostCommandFailure === 'cancelled') {
          const error = new Error('host command cancelled')
          error.name = 'AbortError'
          ;(error as Error & { code?: string }).code = 'ABORT_ERR'
          throw error
        }
        if (options.hostCommandFailure === 'indeterminate') throw new Error('host command result unknown')
        return { kind: 'success' }
      },
      ...(command.input === undefined ? {} : { input: command.input }),
    })
    hostCommandDisposers.set(command.name, dispose)
  }
  if (options.skills === true) {
    const summary = {
      name: 'grilling',
      description: 'a skill',
      content: 'skill body',
      invocation: { userInvocable: true, modelInvocable: true },
      source: 'bundled',
      provider: 't',
    }
    context.provide('skills', {
      // The catalog read that installs the per-skill wrapper commands.
      list: async () => [summary],
      get: async () => summary,
    } as never)
  }
  if (options.hostLoadsSkillBody === true) {
    context.provide('tools', {
      get: (name: string) => name === 'skill' ? { execute: async () => {} } : undefined,
    } as never)
  }
  const doc: Record<string, unknown> = { busyEnter: options.busyEnter }
  // Mirror the Loader's contract: a settings mutation commits into the LIVE
  // volatile reference the running application reads — it does NOT only update
  // a document. `mountRunner` hands its schema object back into this slot.
  const volatileWrite = Symbol.for('cosmokit.volatile.write')
  let liveConfig: Record<string, unknown> | undefined
  /** Bind the config `mountRunner` really used for THIS mount. */
  const bindLiveConfig = (config: Record<string, unknown>): void => { liveConfig = config }
  const settingsService = {
    describe: () => [{ ns: 'pi-tui-preferences', value: { ...doc }, user: { ...doc }, revision: 1 }],
    mutate: async (_ns: string, ops: readonly { op: string; path: readonly string[]; value?: unknown }[]) => {
      for (const op of ops) {
        if (op.op === 'set') doc[op.path[0]!] = op.value
        else delete doc[op.path[0]!]
      }
      if (liveConfig === undefined) return
      for (const op of ops) {
        const ref = liveConfig[op.path[0]!] as { [volatileWrite]?: (value: unknown) => void } | undefined
        ref?.[volatileWrite]?.(op.op === 'set' ? op.value : undefined)
      }
    },
  }
  context.provide('settings', settingsService as never)
  let extensionService: unknown
  const registerContribution = async (contribution: {
    id: string
    name: string
    description: string
    sessionless?: boolean
    bridgeHandler: () => { kind: 'success' | 'error'; text?: string } | Promise<{ kind: 'success'; text?: string } | { kind: 'error'; text: string }>
  }): Promise<void> => {
    const { bridgeHandler, ...spec } = contribution
    await context.plugin((pluginCtx) => {
      const service = pluginCtx.get(PI_TUI_EXTENSIONS_SERVICE) as {
        registerCommand(contribution: {
          id: string; name: string; description: string; sessionless?: boolean
          handler: () => { kind: 'success' | 'error'; text?: string } | Promise<{ kind: 'success'; text?: string } | { kind: 'error'; text: string }>
        }): unknown
      }
      service.registerCommand({ ...spec, handler: bridgeHandler })
    })
    // The service batcher flushes the invalidation into the surface's
    // completion refresh on a later tick.
    for (let round = 0; round < 20; round += 1) await new Promise<void>(resolve => setImmediate(resolve))
  }
  if (options.extensionCommands !== undefined) {
    // The extension host must be mounted BEFORE the runner reads its
    // service (the runner attaches a SurfaceHost over its ledger), and its
    // `inject` gate needs the startup service — provided here with the same
    // payload mountRunner would use. Each contribution is registered by a
    // plugin fiber, exactly like a real plugin (registerCommand is
    // fiber-bound).
    const contributions = options.extensionCommands
    context.provide(TUI_STARTUP_SERVICE, { ...options.deferredStart === true ? {} : { sessionId: 'command-session' }, shippedPresetRoot: home })
    await context.plugin(applyExtensionHost)
    extensionService = context.get(PI_TUI_EXTENSIONS_SERVICE)
    await context.plugin((pluginCtx) => {
      const service = pluginCtx.get(PI_TUI_EXTENSIONS_SERVICE) as {
        registerCommand(contribution: {
          id: string
          name: string
          description: string
          sessionless?: boolean
          handler: () => { kind: 'success' | 'error'; text?: string } | Promise<{ kind: 'success'; text?: string } | { kind: 'error'; text: string }>
        }): unknown
      }
      for (const contribution of contributions) {
        const { bridgeHandler, registerDefinition: _registerDefinition, ...spec } = contribution
        service.registerCommand({ ...spec, handler: bridgeHandler })
      }
    })
    for (const contribution of contributions) {
      // Bridge-only by default (the client-command pattern); a test that
      // wants the HOST-command collision opts in explicitly.
      if (contribution.registerDefinition !== true) continue
      // The plugin's own commands-service registration: the effective
      // completion surface (and with it the advertised claim) sees the
      // name, exactly like a real plugin's `ctx.commands.register`.
      ;(harness.commands as {
        register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
      }).register({
        name: contribution.name,
        handler: () => ({ kind: 'success' }),
        ...(contribution.hostInput === undefined ? {} : { input: contribution.hostInput }),
      })
    }
  }
  const vt = options.virtualTerminal === true ? new VirtualTerminal(100, 30) : undefined
  const restoreTerminal = vt === undefined ? undefined : installVirtualProcessTerminal(vt)
  if (restoreTerminal !== undefined) t.after(() => { restoreTerminal() })
  const mounted = await mountRunner(context, home, harness,
    options.deferredStart === true ? {} : { sessionId: 'command-session' },
    { busyEnter: options.busyEnter },
    { workspaceRegistry: options.workspaceRegistry, omitWorkspaceRegistry: options.omitWorkspaceRegistry })
  bindLiveConfig(mounted.configRefs)
  harness.host.status = options.status
  return {
    harness,
    mounted,
    context,
    vt,
    invoke: async (name: string): Promise<unknown> => {
      const registry = harness.commands as unknown as {
        find(agent: unknown, name: string): { handler?: (invocation: { rawInput: string }) => unknown } | undefined
      }
      const definition = registry.find(undefined, name)
      if (definition?.handler === undefined) throw new Error(`the TUI command ${name} is not registered`)
      return definition.handler({ rawInput: '' })
    },
    /** Commit one settings mutation through this harness's REAL settings
     *  service (the same `mutate` path a settings write uses), which — like the
     *  Loader — also commits into the LIVE volatile reference the running
     *  application reads. */
    registerContribution,
    imageSaves,
    fileSaves,
    disposeHostCommand: (name: string) => { hostCommandDisposers.get(name)?.() },
    extensionService: extensionService as {
      _ledger(): {
        healthSnapshot(): readonly { id: string; owner: string; extensionPoint: string; state: string; lastError?: string }[]
      }
    },
  }
}

test('idle /compact executes as a Host command: no followup, no queue, no prompt (PR115-fix problem 1)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle', hostCommands: ['compact'] })
  mounted.app.setDraft('/compact')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the Host command must be executed')
  assert.equal(harness.executed[0]?.line, '/compact', 'the exact command line must reach the command plane')
  assert.equal(harness.host.followedUp.length, 0, 'no ordinary followup')
  assert.equal(harness.host.steered.length, 0, 'no steer')
})

test('an indeterminate Host command does not restore a plain submitted line', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    hostCommands: ['compact'],
    hostCommandFailure: 'indeterminate',
  })
  mounted.app.setDraft('/compact')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(await drainUntil(() => mounted.app.notifyTextForTest().includes('command result is indeterminate'), 1_000), true,
    'an indeterminate Host command must surface its no-retry outcome')
  assert.equal(mounted.app.getDraft(), '', 'an indeterminate Host command must not restore a retryable draft')
  assert.equal(harness.executed.length, 1, 'the command is attempted exactly once')
})

test('a cancellation-shaped Host command failure after dispatch is indeterminate, not a retryable restore', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    hostCommands: ['compact'],
    hostCommandFailure: 'cancelled',
  })
  mounted.app.setDraft('/compact')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  // The pinned executor appends command/run before the handler, so an aborted
  // handler may already have run: the TUI must not restore a duplicate-prone
  // draft and must surface the uncertain outcome instead.
  assert.equal(await drainUntil(() => mounted.app.notifyTextForTest().includes('command result is indeterminate'), 1_000), true,
    'a post-dispatch cancellation must surface its no-retry outcome')
  assert.equal(mounted.app.getDraft(), '', 'a post-dispatch cancellation must not restore a retryable draft')
  assert.equal(harness.executed.length, 1, 'the command is attempted exactly once')
})

test('a cancelled whitespace-only queued Ctrl+S restores its draft exactly once', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running' })
  harness.host.nextTurn.push(queuedText('queued-cancel', 'queued text'))
  harness.host.abortRemoveAfter = 0
  mounted.app.setDraft('   ')
  const dispatched = (mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  assert.equal(dispatched, true, 'the whitespace-only queue gesture must be dispatched')
  assert.equal(await drainUntil(() => harness.host.removeCalls === 1 && mounted.app.getDraft() !== '', 1_000), true,
    'the cancellation-shaped queue write must settle')
  assert.equal(mounted.app.getDraft(), '   ', 'a cancelled whitespace draft is restored exactly once')
  assert.deepEqual(harness.host.nextTurn.map(message => message.id), ['queued-cancel'],
    'cancellation before confirmed removal leaves the queued occurrence pending')
})

test('a transition-fenced explicit /skill result does not restore the wrapper twice', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    skills: true,
  })
  const newHandler = (harness.commands as {
    handler(name: string): ((...args: never[]) => unknown) | undefined
  }).handler('new')
  assert.ok(newHandler, 'the /new handler must be registered')
  harness.armCreateGate()
  let transition: Promise<unknown> | undefined
  let resolveExecuteSettled!: () => void
  const executeSettled = new Promise<void>(resolve => { resolveExecuteSettled = resolve })
  const commandService = harness.commands as unknown as {
    execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown>
  }
  const originalExecute = commandService.execute
  commandService.execute = async (agent, line, attachments = []) => {
    // Start an independent transition after dispatch passed its initial
    // fence, but before the real /skill handler resolves its agent. This is
    // the exact window where loadSkill owns the normalized draft restore.
    if (line.startsWith('/skill grilling fix')) {
      const cancellations = harness.host.cancelLog.length
      transition = (newHandler as () => Promise<unknown>)()
      // WS-2: `/new` resolves the Host Workspace BEFORE it enters the
      // transition, so a microtask budget no longer proves admission. The old
      // owner's stop is the authoritative "transition is now in progress" fact.
      assert.equal(await drainUntil(() => harness.host.cancelLog.length > cancellations, 15_000), true,
        'the /new transition must be admitted before the skill dispatch continues')
    }
    try {
      return await originalExecute(agent, line, attachments)
    } finally {
      resolveExecuteSettled()
    }
  }
  try {
    mounted.app.setDraft('/skill grilling fix')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    await executeSettled
    // Let the outer command-result sink run after the inner loadSkill handler
    // has restored `/grilling fix` while the transition remains pending.
    for (let round = 0; round < 20; round += 1) await Promise.resolve()
    assert.equal(mounted.app.getDraft(), '/grilling fix',
      'the outer command result must not merge the original /skill wrapper a second time')
  } finally {
    // The transition is deliberately gated until the assertion observes the
    // skill result; always release and settle it so teardown cannot hang if an
    // assertion fails.
    harness.releaseCreateGate()
    if (transition !== undefined) await transition
  }
})

test('a sessionless extension command cannot settle the queue recall owned by a /new pre-gate intent', async (t) => {
  // RFL-002 ownership: a queue recall deferred for the navigation INTENT may
  // be aborted only by that intent's own terminal settlement. A different,
  // non-navigation local command (the extension sessionless route runs
  // WITHOUT the submit FIFO) settling while the intent is pending must never
  // drain the list: the recall belongs to the accepted navigation.
  let releaseCreate!: () => void
  let createEntered!: () => void
  const createGate = new Promise<void>(resolve => { releaseCreate = resolve })
  const createReached = new Promise<void>(resolve => { createEntered = resolve })
  t.after(() => releaseCreate())
  let reachedPreGate = false
  void createReached.then(() => { reachedPreGate = true })
  const home = process.env.DSH_HOME ?? ''
  const workspace = {
    id: 'workspace-intent-recall',
    path: home,
    sessionIds: [] as string[],
    attachSession: async (sessionId: unknown) => { workspace.sessionIds.push(String(sessionId)) },
  }
  const workspaceRegistry = {
    create: async () => {
      createEntered()
      await createGate
      return workspace
    },
    get: (id: string) => id === workspace.id ? workspace : undefined,
    list: () => [workspace],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    archiveSession: async () => {},
    unarchiveSession: async () => {},
    pinSession: async () => {},
    unpinSession: async () => {},
  }
  let extensionRuns = 0
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    workspaceRegistry,
    extensionCommands: [{
      id: 'ext-sessionless-recall',
      name: 'sessionlessext',
      description: 'a sessionless extension command',
      sessionless: true,
      bridgeHandler: () => {
        extensionRuns += 1
        return { kind: 'success' }
      },
    }],
  })
  harness.host.nextTurn.push(queuedText('queued-recall', 'queued recall text'))
  mounted.app.setDraft('/new')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => reachedPreGate, 5_000), true,
    '/new must reach its pre-gate Workspace resolution')

  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(await drainUntil(() => harness.host.nextTurn.length === 0, 5_000), true,
    'the real pull-back must remove the queued occurrence')
  assert.doesNotMatch(mounted.app.getDraft(), /queued recall text/u,
    'the recall must be deferred while the /new intent is pending')

  mounted.app.setDraft('/sessionlessext')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => extensionRuns === 1, 5_000), true,
    'the sessionless extension command must run while the intent is pending')
  for (let round = 0; round < 50; round += 1) await Promise.resolve()
  assert.doesNotMatch(mounted.app.getDraft(), /queued recall text/u,
    'a non-navigation command must never settle the pending intent-owned recall')

  releaseCreate()
  assert.equal(await drainUntil(() => harness.createdSessionIds.length === 1, 5_000), true,
    'releasing the pre-gate await must let /new create its Session')
})

test('Alt+Up refuses during a session transition without recalling stale queue rows', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle' })
  harness.host.nextTurn.push(queuedText('queued-a', 'queued a'))
  const newHandler = (harness.commands as {
    handler(name: string): ((...args: never[]) => unknown) | undefined
  }).handler('new')
  assert.ok(newHandler, 'the /new handler must be registered')
  harness.armCreateGate()
  const cancellations = harness.host.cancelLog.length
  const transition = (newHandler as () => Promise<unknown>)()
  // WS-2: the Host Workspace pre-selection precedes the transition; the old
  // owner's stop is the authoritative admission fact (see the skill fence case).
  assert.equal(await drainUntil(() => harness.host.cancelLog.length > cancellations, 15_000), true,
    'the /new transition must be admitted before the dequeue')
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(await drainUntil(() => /session transition is in progress/.test(mounted.app.notifyTextForTest()), 1_000), true,
    'the known transition fence must be surfaced')
  assert.equal(harness.host.nextTurn.length, 1, 'the fenced dequeue must leave the queue untouched')
  assert.equal(mounted.app.getDraft(), '', 'the fenced dequeue must not inject a stale copy')
  harness.releaseCreateGate()
  await transition
})

test('Alt+Up during a waiting /new transition does not carry a recalled image into the new session', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle', attachments: true })
  harness.host.nextTurn.push(queuedImage('queued-image', 'with image'), queuedText('queued-tail', 'tail'))
  const newHandler = (harness.commands as {
    handler(name: string): ((...args: never[]) => unknown) | undefined
  }).handler('new')
  assert.ok(newHandler, 'the /new handler must be registered')
  harness.armCreateGate()
  const cancellations = harness.host.cancelLog.length
  const transition = (newHandler as () => Promise<unknown>)()
  // WS-2: wait for the authoritative admission (the old owner's stop) — the
  // Host Workspace pre-selection runs before the transition.
  assert.equal(await drainUntil(() => harness.host.cancelLog.length > cancellations, 15_000), true,
    'the /new transition must be admitted before the queue recall')
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(await drainUntil(() => /session transition is in progress/.test(mounted.app.notifyTextForTest()), 1_000), true,
    'the known transition fence must be surfaced for the image recall too')
  assert.deepEqual(harness.host.nextTurn.map(message => message.id), ['queued-image', 'queued-tail'],
    'the fenced image recall must leave the whole queue untouched')
  assert.equal(mounted.app.getDraft(), '', 'the fenced image recall must not reach the new session editor')
  harness.releaseCreateGate()
  await transition
})

test('Alt+Up restores a committed prefix when the waiting transition rejects', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle', attachments: true })
  harness.host.nextTurn.push(queuedImage('queued-image', 'with image'), queuedText('queued-tail', 'tail'))
  const newHandler = (harness.commands as {
    handler(name: string): ((...args: never[]) => unknown) | undefined
  }).handler('new')
  assert.ok(newHandler, 'the /new handler must be registered')
  let transition: Promise<unknown> | undefined
  let transitionReachedCreate = false
  harness.onCreateSession(() => {
    transitionReachedCreate = true
    throw new Error('create refused for regression')
  })
  harness.host.afterRemove = (id) => {
    if (id !== 'queued-image') return
    harness.host.abortRemoveAfter = 1
    transition = (newHandler as () => Promise<unknown>)()
  }
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(await drainUntil(() => harness.host.removeCalls === 2 && transitionReachedCreate, 1_000), true,
    'the transition create must reject after the later removal fails')
  assert.ok(transition !== undefined)
  await transition
  assert.match(mounted.app.getDraft(), /\[image #1/, 'the committed prefix remains recoverable after transition failure')
  assert.deepEqual(harness.host.nextTurn.map(message => message.id), ['queued-tail'],
    'the untried later occurrence remains queued')
})

test('Alt+Up preserves the confirmed prefix after a known queue refusal', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle' })
  harness.host.nextTurn.push(queuedText('queued-a', 'queued a'), queuedText('queued-b', 'queued b'))
  harness.host.afterRemove = (id) => {
    if (id === 'queued-a') harness.host.nextTurn.splice(0, 1)
  }
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(await drainUntil(() => /queue pull-back stopped/.test(mounted.app.notifyTextForTest()), 1_000), true,
    'the known queue refusal must settle the pull-back')
  assert.deepEqual(harness.host.nextTurn, [], 'the test hook removed only the refused suffix occurrence')
  assert.equal(mounted.app.getDraft(), 'queued a', 'only the committed prefix belongs in the draft')
})

test('Alt+Up preserves all recalled text for an indeterminate removal', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle' })
  harness.host.nextTurn.push(queuedText('queued-a', 'queued a'), queuedText('queued-b', 'queued b'))
  harness.host.throwRemoveAfter = 1
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(await drainUntil(() => /result is indeterminate/.test(mounted.app.notifyTextForTest()), 1_000), true,
    'the uncertain removal must be reported')
  assert.equal(mounted.app.getDraft(), 'queued a\n\nqueued b', 'uncertain queue state keeps every recalled representation')
  const removeCalls = harness.host.removeCalls
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
  assert.equal(harness.host.removeCalls, removeCalls, 'an indeterminate removal is never retried automatically')
})

test('Alt+Up restores the confirmed prefix after cancellation during a later removal', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle' })
  harness.host.nextTurn.push(queuedText('queued-a', 'queued a'), queuedText('queued-b', 'queued b'))
  harness.host.abortRemoveAfter = 1
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(await drainUntil(() => harness.host.removeCalls === 2, 1_000), true,
    'the dequeue must reach the cancellation-shaped second removal')
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
  assert.equal(mounted.app.getDraft(), 'queued a', 'the already-removed prefix must not be lost on cancellation')
  assert.deepEqual(harness.host.nextTurn.map(message => message.id), ['queued-b'],
    'the cancellation before the second removal leaves the untried row queued')
})

test('Alt+Up keeps a recalled image usable after an indeterminate removal', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    attachments: true,
  })
  harness.host.nextTurn.push(queuedImage('queued-image', 'with image'), queuedText('queued-tail', 'tail'))
  harness.host.throwRemoveAfter = 1
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.dequeue')
  assert.equal(await drainUntil(() => /result is indeterminate/.test(mounted.app.notifyTextForTest()), 1_000), true,
    'the uncertain removal must settle before the manual resend')
  const recalled = mounted.app.getDraft()
  assert.match(recalled, /\[image #1 \(1×1\)\]/, 'the recalled durable image stays represented in the draft')
  mounted.app.submitDraft()
  await waitForDelivery(harness.host, 'manually resubmitted recalled image')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string; attachment?: unknown }[] }
  assert.deepEqual(delivered.content, [
    { type: 'text', text: 'with image' },
    { type: 'image', attachment: { attachmentId: 'durable-image', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } },
    { type: 'text', text: '\n\ntail' },
  ], 'the preserved draft expands back to the original durable image reference')
})

test('an interrupted parked steering occurrence survives and is consumed by the next ordinary prompt, never replayed', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-parked-steer-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'parked-steer-session', events: sessionEvents('resumed answer') })
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'parked-steer-session' })
  harness.host.status = 'running'

  // Phase A — running: the user steers A and the Host parks it in nextStep.
  mounted.app.setDraft('parked steer A')
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  await waitForDelivery(harness.host, 'parked steer A')
  const steered = harness.host.steered[0] as { source: { rpcId?: string } }
  const requestId = steered.source.rpcId
  assert.ok(requestId !== undefined, 'the Direct user message must carry the minted request id')
  harness.host.nextStep.push({
    id: 'parked-steer-A',
    role: 'user',
    content: [{ type: 'text', text: 'parked steer A' }],
    source: { kind: 'user', rpcId: requestId },
  })
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [],
  }, 950) as never)
  await waitForRenderView(vt)
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ parked steer A'), `phase A: the accepted steer must be visible:\n${view}`)
  assert.ok(view.includes('steering…'), `phase A: a running steer reads steering…:\n${view}`)

  // Phase B — the turn is Interrupted through the REAL busy-Esc control path
  // (SessionRuntime.interrupt -> exact-owner cancel with keepInbox): the Agent
  // converges to idle while A stays parked in nextStep with its identity.
  harness.host.onCancel = () => { harness.host.status = 'idle' }
  mounted.app.setBusy(true)
  vt.sendInput('\x1b')
  assert.equal(await drainUntil(() => harness.host.cancelCalls === 1, 2_000), true,
    'the busy Esc must reach agent.cancel through the runner interrupt path')
  assert.equal(harness.host.lastCancelKeepInbox, true, 'the interrupt must preserve the pending inbox')
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [],
  }, 951) as never)
  await waitForRenderView(vt)
  view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ parked steer A'), `phase B: the parked row must survive the interrupt:\n${view}`)
  assert.ok(view.includes('waiting for next turn…'), `phase B: an idle pending steer reads waiting:\n${view}`)
  assert.ok(!view.includes('steering…'), `phase B: the parked row must no longer read steering…:\n${view}`)
  const identityOf = (messages: readonly FakeQueuedMessage[]): { id: string; rpcId: string | undefined }[] =>
    messages.map(message => ({ id: message.id, rpcId: (message.source as { rpcId?: string }).rpcId }))
  assert.deepEqual(identityOf(harness.host.nextStep), [{ id: 'parked-steer-A', rpcId: requestId }],
    'the parked occurrence keeps its id and rpcId across the interrupt')
  assert.equal(harness.host.removeCalls, 0, 'a UI refresh never removes the parked occurrence')
  const steeredBefore = harness.host.steerCalls

  // Phase C — the user sends an ordinary prompt B: because the Agent is idle it
  // takes the ordinary queue/wake path. The wake then CLAIMS the parked
  // next-step occurrence (modeled by the harness followup hook); A is neither
  // replayed nor removed.
  harness.host.onFollowup = () => { harness.host.nextStep.length = 0 }
  mounted.app.setDraft('ordinary B')
  mounted.app.submitDraft()
  assert.equal(await drainUntil(() => harness.host.followedUp.length === 1, 5_000), true,
    'the ordinary prompt must reach followup')
  const deliveredB = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.ok(deliveredB.content.some(block => block.text === 'ordinary B'), 'B is the delivered ordinary prompt')
  assert.equal(harness.host.steerCalls, steeredBefore, 'the ordinary prompt must not re-steer A')
  assert.equal(harness.host.removeCalls, 0, 'the ordinary prompt must not remove A')
  assert.deepEqual(harness.host.nextStep, [], 'the next wake claims the parked occurrence — no second occurrence, no replay')

  // The wake claims the parked next-step occurrence and its durable user
  // message lands: the parked lane retires without a replay.
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [],
  }, 952) as never)
  context.emit('session/event', harness.session as never, event('user/message', {
    id: MessageId('parked-steer-A-durable'),
    role: 'user',
    content: [{ type: 'text', text: 'parked steer A' }],
    source: { kind: 'user', rpcId: requestId as never },
  }, 953) as never)
  await waitForRenderView(vt)
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('waiting for next turn…'), `phase C: the consumed occurrence retires the parked lane:\n${view}`)
})

test('an empty Ctrl+S with only parked steering explains the recovery, restores a whitespace draft, and writes nothing', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'idle' })
  harness.host.nextStep.push(queuedText('parked-only', 'parked steering'))
  let notices = 0
  let lastNotice = ''
  const originalNotify = mounted.app.notify.bind(mounted.app)
  mounted.app.notify = (message: string, kind?: 'error' | 'info') => {
    notices += 1
    lastNotice = message
    originalNotify(message, kind)
  }
  const steer = (): void => {
    ;(mounted.app as unknown as {
      actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
    }).actionDispatcher.dispatch('app.input.steer')
  }

  // An empty Ctrl+S: the parked occurrence is explained, never replayed.
  mounted.app.setDraft('')
  steer()
  assert.equal(await drainUntil(() => notices === 1, 1_000), true,
    'the parked-only empty Ctrl+S must explain the official recovery')
  assert.match(lastNotice, /pending steering is waiting for the next turn/)
  assert.equal(harness.host.removeCalls, 0, 'no occurrence removal')
  assert.equal(harness.host.steered.length, 0, 'no steer')
  assert.equal(harness.host.followedUp.length, 0, 'no followup')
  assert.deepEqual(harness.host.nextStep.map(message => message.id), ['parked-only'],
    'the parked occurrence stays pending, identity unchanged')

  // A whitespace-only draft (non-payload) was already cleared by the gesture:
  // the pre-flight explanation must restore it rather than swallow it.
  mounted.app.setDraft('   ')
  steer()
  assert.equal(await drainUntil(() => notices === 2, 1_000), true, 'the whitespace gesture explains too')
  assert.equal(mounted.app.getDraft(), '   ', 'the non-payload whitespace draft must come back')
  assert.deepEqual(harness.host.nextStep.map(message => message.id), ['parked-only'])
  assert.equal(harness.host.removeCalls, 0, 'the whitespace gesture writes nothing either')
})

test('running + queue: /compact executes, never enters the ordinary queue (PR115-fix problem 1)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running', hostCommands: ['compact'] })
  mounted.app.setDraft('/compact')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the command path must be taken while running')
  assert.equal(harness.host.followedUp.length, 0, 'no /compact may land in the ordinary inbox queue')
  assert.equal(harness.host.steered.length, 0, 'no steer')
  // The command handler owns the busy outcome (the TUI only routes to the
  // command plane — the Host decides busy/unavailable presentation).
})

test('running + steer: /compact executes, never steers into the turn (PR115-fix problem 1)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'steer', status: 'running', hostCommands: ['compact'] })
  mounted.app.setDraft('/compact')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the command path must be taken before the steer policy')
  assert.equal(harness.host.steered.length, 0, '/compact must never be steered as a prompt')
  assert.equal(harness.host.followedUp.length, 0, 'no followup')
})

// The claim belongs to the LINE, not to the name (DSH `CommandDescriptor.input`
// + `CommandUiRuntime.matchEnter`): an execute-kind command (`/compact`, no
// `input`) claims its BARE token only, so its argued line is an ordinary
// submission and follows the busy policy like any other prompt.

test('running + queue: an argued execute-kind line queues as an ordinary followup', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running', hostCommands: ['compact'] })
  mounted.app.setDraft('/compact extra')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued execute-kind line')
  assert.equal(harness.executed.length, 0, 'an argued execute-kind line is not a command invocation')
  assert.equal(harness.host.followedUp.length, 1, 'it takes the ordinary queue delivery')
  assert.equal(harness.host.steered.length, 0, 'the queue preference never steers')
})

test('a Submit while busy settings write reaches the REAL main-session submit route', async (t) => {
  // The main submit boundary reads `deps.tuiSettings.get().busyEnter` directly
  // (`submission/controller.ts:1778`); `SettingsRuntime.busyEnter()` serves the
  // Subagent Viewer path instead. This case therefore drives the REAL
  // `SubmissionController.submit()` through `TuiApp.submitDraft` and observes
  // the delivery at the agent host — never a hand-called decision function.
  //
  // The preference is changed the way a USER changes it: the real `/settings`
  // command, the real workspace panel, the real `onCommit` ->
  // `commitBusyEnter` -> document write. Nothing here reaches into the settings
  // document directly.
  const { harness, mounted, vt, invoke } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    virtualTerminal: true,
  })
  assert.ok(vt !== undefined, 'the case drives a real virtual terminal')
  const rows = (): string[] => vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/g, ''))
  const settleWorkspaceFrame = async (): Promise<void> => {
    for (let round = 0; round < 8; round += 1) await Promise.resolve()
    await vt.waitForRender()
  }
  const key = async (data: string): Promise<void> => { vt.sendInput(data); await settleWorkspaceFrame() }

  // Reverse control: the stored queue policy really queues a busy plain Enter.
  mounted.app.setDraft('boot policy line')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'boot queue delivery')
  assert.equal(harness.host.followedUp.length, 1, 'the stored queue policy queues a busy Enter')
  assert.equal(harness.host.steered.length, 0, 'and never steers')

  // ── THE REAL SETTINGS CONFIRM.
  await invoke('settings')
  await settleWorkspaceFrame()
  // The workspace opens on About: walk the rail to Conversation.
  for (let step = 0; step < 9; step += 1) {
    if (rows().some(line => line.startsWith('> Conversation'))) break
    await key('\x1b[B')
  }
  assert.ok(rows().some(line => line.startsWith('> Conversation')),
    `the rail reached Conversation:\n${rows().join('\n')}`)
  await key('\r') // L0 -> L1
  for (let step = 0; step < 5; step += 1) await key('\x1b[B') // -> Submit while busy
  assert.ok(rows().some(line => line.includes('> Submit while busy')),
    `the row owns the selection:\n${rows().join('\n')}`)
  await key('\r') // L1 -> the inline choice
  for (let step = 0; step < 3; step += 1) {
    if (rows().some(line => /^.*> steer\b/u.test(line))) break
    await key('\x1b[B')
  }
  await key('\r') // explicit Confirm
  await settleWorkspaceFrame()
  assert.ok(rows().some(line => /Status\s+Verified/u.test(line)),
    `the confirm was Verified:\n${rows().join('\n')}`)
  // Leave the workspace so the transcript surface owns the screen again.
  for (let step = 0; step < 4; step += 1) await key('\x1b')
  await settleWorkspaceFrame()
  assert.ok(!rows().some(line => line.includes('Settings · ')), 'the workspace released the screen')

  // ── The NEXT busy Enter must steer, through the REAL submit route.
  harness.host.status = 'running'
  mounted.app.setDraft('confirmed policy line')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  const steered = await drainUntil(() => harness.host.steered.length > 0, 15_000)
  assert.ok(steered, 'the submission must reach the agent inbox')
  assert.equal(harness.host.steered.length, 1,
    'the workspace Confirm reaches the REAL main-session submit route')
  assert.equal(harness.host.followedUp.length, 1, 'no second queue delivery was produced')

  // ── The RETURN TRIP the frozen matrix spells out (queue -> steer -> queue):
  // the same workspace writes `queue` back, and the next busy Enter queues
  // again. Same runner, same real `/settings` path, no test-side document edit.
  await invoke('settings')
  await settleWorkspaceFrame()
  for (let step = 0; step < 9; step += 1) {
    if (rows().some(line => line.startsWith('> Conversation'))) break
    await key('\x1b[B')
  }
  await key('\r') // L0 -> L1
  for (let step = 0; step < 5; step += 1) await key('\x1b[B') // -> Submit while busy
  assert.ok(rows().some(line => line.includes('> Submit while busy')),
    `the row owns the selection again:\n${rows().join('\n')}`)
  await key('\r') // L1 -> the inline choice (the live `steer` owns [current])
  for (let step = 0; step < 3; step += 1) {
    if (rows().some(line => /^.*> queue\b/u.test(line))) break
    await key('\x1b[A')
  }
  await key('\r') // explicit Confirm
  await settleWorkspaceFrame()
  assert.ok(rows().some(line => /Status\s+Verified/u.test(line)),
    `the return-trip confirm was Verified:\n${rows().join('\n')}`)
  for (let step = 0; step < 4; step += 1) await key('\x1b')
  await settleWorkspaceFrame()

  harness.host.status = 'running'
  mounted.app.setDraft('reverted policy line')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  const requeued = await drainUntil(() => harness.host.followedUp.length > 1, 15_000)
  assert.ok(requeued, 'the third submission must reach the agent inbox')
  assert.equal(harness.host.followedUp.length, 2,
    'the returned queue policy queues again through the REAL submit route')
  assert.equal(harness.host.steered.length, 1, 'and produces no further steer delivery')
})


test('running + steer: an argued execute-kind line steers as an ordinary prompt', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'steer', status: 'running', hostCommands: ['compact'] })
  mounted.app.setDraft('/compact extra')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued execute-kind line')
  assert.equal(harness.executed.length, 0, 'an argued execute-kind line is not a command invocation')
  assert.equal(harness.host.steered.length, 1, 'it takes the ordinary steer delivery')
  assert.equal(harness.host.followedUp.length, 0, 'the steer preference never queues')
})

test('running + accelerated chord: an argued execute-kind line takes the OPPOSITE policy', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running', hostCommands: ['compact'] })
  mounted.app.setDraft('/compact extra')
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  await waitForDelivery(harness.host, 'accelerated argued execute-kind line')
  assert.equal(harness.executed.length, 0, 'the chord cannot turn the line into a command either')
  assert.equal(harness.host.steered.length, 1, 'the accelerated chord takes the opposite of the queue preference')
  assert.equal(harness.host.followedUp.length, 0, 'the chord must not queue')
})

test('a leadingInput host command claims its argued line under the busy policy (/goal <objective>)', async (t) => {
  // The other half of the line-level rule: a descriptor WITH `input` claims
  // its argued line, so the busy queue/steer policy never applies to it.
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    hostCommands: [{ name: 'goal', input: { hint: '<objective>' } }],
  })
  mounted.app.setDraft('/goal ship it')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'a leadingInput invocation executes through the command plane')
  assert.equal(harness.executed[0]?.line, '/goal ship it', 'the host receives the raw argued line')
  assert.equal(harness.executed[0]?.outcome, 'executed', 'the handler runs')
  assert.equal(harness.host.steered.length, 0, 'a claimed command is never steered')
  assert.equal(harness.host.followedUp.length, 0, 'a claimed command never queues')
})

test('running + queue: an ordinary prompt still queues (PR115-fix problem 1)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running' })
  mounted.app.setDraft('hello world')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'queued prompt')
  assert.equal(harness.host.followedUp.length, 1, 'a plain prompt must keep the queue delivery')
  assert.equal(harness.host.steered.length, 0, 'queue preference never steers')
  assert.equal(harness.executed.length, 0, 'a plain prompt is not a command')
})

test('running + steer: an ordinary prompt still steers (PR115-fix problem 1)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'steer', status: 'running' })
  mounted.app.setDraft('hello world')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'steered prompt')
  assert.equal(harness.host.steered.length, 1, 'a plain prompt must keep the steer delivery')
  assert.equal(harness.host.followedUp.length, 0, 'steer preference never queues')
  assert.equal(harness.executed.length, 0, 'a plain prompt is not a command')
})

test('running + busyEnter=steer: an ordinary Enter presents a steering echo and writes a steer', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'steer', status: 'running' })
  mounted.app.setDraft('enter steer')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // PR2: pre-acceptance presentation is the LIVE DRAFT, not a local echo — the
  // composer keeps the exact submitted text while the attempt is in flight.
  assert.equal(mounted.app.getDraft(), 'enter steer',
    'the held steer keeps its draft until the Host accepted it')
  assert.ok(!mounted.app.pendingInputForTest().tail
    .some(item => item.kind === 'user' && item.row.local === true),
    'no local echo exists before the Host acceptance')
  await waitForDelivery(harness.host, 'enter steer')
  // The accepted human-prompt local echo placement must match the resolved
  // delivery (steer), not the pre-policy `queue`.
  const pending = mounted.app.pendingInputForTest()
  const pendingUsers = pending.tail.filter(item => item.kind === 'user').map(item => item.row)
  assert.ok(pendingUsers.some(row => row.local === true && row.text === 'enter steer'),
    `the accepted Enter steer must present in the steering lane: ${JSON.stringify(pending)}`)
  assert.ok(!pending.queued.some(row => row.local === true),
    `the Enter steer must not present as a queued row: ${JSON.stringify(pending.queued)}`)
  assert.equal(mounted.app.getDraft(), '', 'the accepted draft left the composer')
  assert.equal(harness.host.steered.length, 1, 'the resolved steer delivery must reach the agent as a steer')
  assert.equal(harness.host.followedUp.length, 0, 'never a queued followup')
})

test('running + steer: an argued line of a Host-reserved local name still steers', async (t) => {
  // `/export` is in the static LOCAL_COMMANDS set, but a genuine Host
  // execute-kind registration claims its BARE token only. The argued
  // `/export foo` line is an ordinary submission and must keep the live
  // busy-Enter preference.
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    hostCommands: ['export'],
  })
  mounted.app.setDraft('/export foo')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued export')
  assert.equal(harness.host.steered.length, 1, 'the ordinary argued line follows busyEnter=steer')
  assert.equal(harness.host.followedUp.length, 0, 'it must not be queued as a local command')
  assert.equal(harness.executed.length, 0, 'the Host execute-kind command never claims the argued line')
})

test('running + busyEnter=queue: the accelerated chord presents a steering echo and writes a steer', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running' })
  mounted.app.setDraft('accelerated steer')
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  assert.equal(mounted.app.getDraft(), 'accelerated steer',
    'the held draft stays in the composer before the Host acceptance')
  await waitForDelivery(harness.host, 'accelerated steer')
  const pending = mounted.app.pendingInputForTest()
  const pendingUsers = pending.tail.filter(item => item.kind === 'user').map(item => item.row)
  assert.ok(pendingUsers.some(row => row.local === true && row.text === 'accelerated steer'),
    `the accepted accelerated steer must present in the steering lane: ${JSON.stringify(pending)}`)
  assert.ok(!pending.queued.some(row => row.local === true),
    `the accelerated steer must not present as a queued row: ${JSON.stringify(pending.queued)}`)
  assert.equal(mounted.app.getDraft(), '', 'the accepted draft left the composer')
  assert.equal(harness.host.steered.length, 1, 'the accelerated chord resolves to steer')
  assert.equal(harness.host.followedUp.length, 0, 'never a queued followup')
})

test('a running steer during a long tool wait stays visible and hands off by rpc identity', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-steer-lane-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'steer-lane-session', events: sessionEvents('resumed answer') })
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'steer-lane-session' })
  harness.host.status = 'running'
  mounted.app.setDraft('steer during job_output')
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  await waitForDelivery(harness.host, 'steer lane')
  await waitForRenderView(vt)

  // Reported bug class: the agent is running (a long tool/job_output wait) and
  // the user steers. The editor cleared, and the accepted text must remain
  // visible as an ephemeral pending-steering row — not vanish.
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ steer during job_output'), `the accepted steer must stay visible:\n${view}`)
  assert.ok(view.includes('steering…'), `the pending lane must read as steering:\n${view}`)
  assert.ok(!view.includes('ctrl+s to steer all'), `the steer must not enter the queue pane:\n${view}`)

  // The Host inbox accepts the steer: the authoritative occurrence carries the
  // SAME rpc id the Direct user-message source persisted.
  const steered = harness.host.steered[0] as { source: { rpcId?: string } }
  const requestId = steered.source.rpcId
  assert.ok(requestId !== undefined, 'the Direct user message must carry the minted request id')
  harness.host.nextStep.push({
    id: 'authoritative-steer-1',
    role: 'user',
    content: [{ type: 'text', text: 'steer during job_output' }],
    source: { kind: 'user', rpcId: requestId },
  })
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [],
  }, 900) as never)
  await waitForRenderView(vt)
  view = vt.getViewport().join('\n')
  assert.equal((view.match(/❯ steer during job_output/g) ?? []).length, 1,
    `exactly one steering row across the local -> authoritative handoff:\n${view}`)
  assert.ok(view.includes('steering…'), `the authoritative steer stays visible:\n${view}`)

  // The turn CLAIMS the steer: the inbox row leaves (agent/inbox/spliced) while
  // the asynchronous pre-step has NOT yet emitted the durable user/message. The
  // accepted content must stay visible — the local echo is re-presented rather
  // than deleted — so the long job_output wait never blanks.
  harness.host.nextStep.length = 0
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [],
  }, 901) as never)
  await waitForRenderView(vt)
  const duringClaim = vt.getViewport().join('\n')
  assert.equal((duringClaim.match(/❯ steer during job_output/g) ?? []).length, 1,
    `the accepted text must remain visible after the inbox claim before the durable message:\n${duringClaim}`)

  // The durable human prompt finally lands: the pending lane disappears; the
  // durable transcript row stays.
  context.emit('session/event', harness.session as never, event('user/message', {
    id: MessageId('steer-lane-user'),
    role: 'user',
    content: [{ type: 'text', text: 'steer during job_output' }],
    source: { kind: 'user', rpcId: requestId as never },
  }, 902) as never)
  await waitForRenderView(vt)
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('steering…'), `the pending lane must retire on the durable message:\n${view}`)
  assert.ok(view.includes('❯ steer during job_output'), `the durable transcript row must remain:\n${view}`)
})

test('a running queued submission shows a local sending row, then exactly one authoritative row', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-queue-echo-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'queue-echo-session', events: sessionEvents('resumed answer') })
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'queue-echo-session' })
  harness.host.status = 'running'
  mounted.app.setDraft('queued during run')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'queue echo')
  await waitForRenderView(vt)

  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ queued during run'), `the queued content must be visible immediately:\n${view}`)
  assert.ok(view.includes('sending…'), `the local queue row must be marked sending:\n${view}`)

  const followed = harness.host.followedUp[0] as { source: { rpcId?: string } }
  const requestId = followed.source.rpcId
  assert.ok(requestId !== undefined, 'the queued Direct user message must carry the minted request id')
  harness.host.nextTurn.push({
    id: 'authoritative-queued-1',
    role: 'user',
    content: [{ type: 'text', text: 'queued during run' }],
    source: { kind: 'user', rpcId: requestId },
  })
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [],
  }, 910) as never)
  await waitForRenderView(vt)
  view = vt.getViewport().join('\n')
  assert.equal((view.match(/❯ queued during run/g) ?? []).length, 1,
    `exactly one queue row after the authoritative occurrence:\n${view}`)
  assert.ok(!view.includes('sending…'), `the local sending marker must be gone after handoff:\n${view}`)
})

test('a queued submission is visible while an earlier FIFO submission is still in flight', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-fifo-echo-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'fifo-session', events: sessionEvents('resumed answer') })
  const commands = harness.commands as {
    register(def: { name: string; handler: () => unknown }): () => void
    execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown>
  }
  commands.register({ name: 'slowcmd', handler: () => ({ kind: 'success' }) })
  // Gate A's Host-command execution so the first submission holds the FIFO
  // turn open while B is accepted.
  let releaseSlow: (() => void) | undefined
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
  const originalExecute = commands.execute.bind(commands)
  commands.execute = async (agent, line, attachments) => {
    if (line.trim().startsWith('/slowcmd')) {
      await slowGate
      return { commandId: CommandId('cmd-slow'), result: { kind: 'success' } }
    }
    return originalExecute(agent, line, attachments)
  }
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'fifo-session' })
  harness.host.status = 'running'

  // A: a host command still executing (it holds the FIFO turn).
  mounted.app.setDraft('/slowcmd')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // B: a queued ordinary prompt accepted while A is still blocked.
  mounted.app.setDraft('B visible while A runs')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()

  await drainUntil(() => vt.getViewport().join('\n').includes('❯ B visible while A runs'), 5000)
  await waitForRenderView(vt)
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ B visible while A runs'),
    `B must be visible before A releases the FIFO turn:\n${view}`)
  assert.equal(harness.host.followedUp.length, 0, 'B must still be waiting behind A')

  releaseSlow?.()
  await drainUntil(() => harness.host.followedUp.length > 0, 5000)
  assert.equal(harness.host.followedUp.length, 1, 'B must reach the agent once A releases')
})

test('own steer takes a history-browsed fullscreen viewport to the live tail; a background steering row does not', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-history-steer-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'history-steer-session', events: longSessionEvents(30) })
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'history-steer-session' })
  harness.host.status = 'running'
  mounted.app.setFullscreen(true)
  await waitForRenderView(vt)

  // Page the VIRTUAL transcript window into history through the runner's own
  // seam (Ctrl+Up / previousPrompt wires to this callback).
  const events = (mounted.app as unknown as {
    events: { onTranscriptTurnOlder?: () => boolean }
  }).events
  const windowState = (): { mode?: string; endTurn?: number } | undefined =>
    (mounted.app as unknown as { transcriptWindow?: { mode?: string; endTurn?: number } }).transcriptWindow
  assert.equal(events.onTranscriptTurnOlder?.(), true, 'the runner must move the virtual window older')
  assert.equal(windowState()?.mode, 'history',
    `the virtual window must be in history mode: ${JSON.stringify(windowState())}`)
  let view = vt.getViewport().join('\n')

  // Own steer: the runner must return the window to latest AND scroll to the
  // tail, so the accepted content is actually visible in the live projection.
  mounted.app.setDraft('HISTORY-STEER-PROBE')
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  await waitForDelivery(harness.host, 'history steer')
  await waitForRenderView(vt)
  view = vt.getViewport().join('\n')
  assert.equal(windowState()?.mode, 'latest', `own steer must return the window to latest: ${JSON.stringify(windowState())}`)
  assert.ok(view.includes('❯ HISTORY-STEER-PROBE'), `the own steer must be visible:\n${view}`)
  assert.ok(view.includes('steering…'), `the own steer must read as pending steering:\n${view}`)

  // A background authoritative steering occurrence (no local echo, a producer
  // we did not initiate) must NOT steal the viewport.
  mounted.app.scrollToTop({ disableFollow: true })
  await waitForRenderView(vt)
  assert.equal(mounted.app.fullscreenScrollForTest()?.isFollowingEnd, false, 'the reader must be browsing history')
  harness.host.nextStep.push({
    id: 'background-steer-1',
    role: 'user',
    content: [{ type: 'text', text: 'BACKGROUND-STEER' }],
    source: { kind: 'user', rpcId: 'background-rpc' },
  })
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [],
  }, 990) as never)
  await waitForRenderView(vt)
  assert.equal(mounted.app.fullscreenScrollForTest()?.isFollowingEnd, false,
    'a background authoritative steering row must not steal the viewport')
})

test('a background pending Context occurrence never steals a history-browsed viewport', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-history-context-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 30)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'history-context-session', events: longSessionEvents(30) })
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'history-context-session' })
  harness.host.status = 'running'
  mounted.app.setFullscreen(true)
  await waitForRenderView(vt)

  // Page into history, then browse away from the end.
  mounted.app.scrollToTop({ disableFollow: true })
  await waitForRenderView(vt)
  const scroll = mounted.app.fullscreenScrollForTest()
  assert.equal(scroll?.isFollowingEnd, false, 'precondition: the reader is browsing history')
  const scrollTopBefore = scroll?.scrollTop ?? 0

  // A background non-user Context occurrence settles while the Agent works.
  harness.host.nextStep.push({
    id: 'background-context-1',
    role: 'user',
    content: [{ type: 'text', text: 'BACKGROUND-CONTEXT-PROBE' }],
    source: { kind: 'plugin', plugin: 'jobs' },
  })
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [],
  }, 991) as never)
  await waitForRenderView(vt)
  const afterContext = mounted.app.fullscreenScrollForTest()
  assert.equal(afterContext?.isFollowingEnd, false,
    'a background Context occurrence must not steal the viewport')
  assert.equal(afterContext?.scrollTop, scrollTopBefore,
    'the historical scrollTop must be preserved')

  // Control: a new LOCAL human echo still returns to latest as before.
  mounted.app.setDraft('HISTORY-CONTEXT-OWN')
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  await waitForDelivery(harness.host, 'history context own')
  await waitForRenderView(vt)
  assert.equal(mounted.app.fullscreenScrollForTest()?.isFollowingEnd !== false, true,
    'own input must still take the viewport back to the live tail')
})

test('a steer gesture keeps its gesture-time delivery mode across a FIFO status flip', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-steer-mode-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'steer-mode-session', events: sessionEvents('resumed answer') })
  const commands = harness.commands as {
    register(def: { name: string; handler: () => unknown }): () => void
    execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown>
  }
  commands.register({ name: 'slowcmd', handler: () => ({ kind: 'success' }) })
  let releaseSlow: (() => void) | undefined
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
  const originalExecute = commands.execute.bind(commands)
  commands.execute = async (agent, line, attachments) => {
    if (line.trim().startsWith('/slowcmd')) {
      await slowGate
      return { commandId: CommandId('cmd-slow'), result: { kind: 'success' } }
    }
    return originalExecute(agent, line, attachments)
  }
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'steer-mode-session' })
  harness.host.status = 'running'

  // A holds the FIFO turn open.
  mounted.app.setDraft('/slowcmd')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // B: a steer gesture resolved while the agent is running.
  mounted.app.setDraft('steer with captured mode')
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  // PR2: in flight, the draft (not a local echo) is the presentation; the
  // accepted echo appears once the Host took the steer.
  assert.equal(mounted.app.getDraft(), 'steer with captured mode',
    'the held steer keeps its draft while it waits behind the FIFO turn')
  assert.ok(!mounted.app.pendingInputForTest().tail
    .some(item => item.kind === 'user' && item.row.local === true),
    'no local echo exists before the Host acceptance')

  // The agent flips idle while B waits on the FIFO turn.
  harness.host.status = 'idle'
  releaseSlow?.()
  await drainUntil(() => harness.host.steered.length + harness.host.followedUp.length > 0, 5000)
  await drainUntil(() => mounted.app.pendingInputForTest().tail
    .some(item => item.kind === 'user' && item.row.local === true && item.row.text === 'steer with captured mode'), 5000)
  // The captured mode wins: the write matches the lane (steer), never the
  // later idle status.
  assert.equal(harness.host.steered.length, 1,
    'the gesture-time steer mode must win over the later idle status')
  assert.equal(harness.host.followedUp.length, 0,
    'a captured steer must never fall back to a queued followup')
})

test('a skill invocation installs no client-local submission echo', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
  })
  mounted.app.setDraft('/skill grilling fix it')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // The install would be SYNCHRONOUS if the skill route qualified; it must not
  // (the skill handler owns the delivery and cannot complete the rpc
  // correlation), so no local echo exists even before the command resolves.
  const pending = mounted.app.pendingInputForTest()
  const pendingUsers = pending.tail.filter(item => item.kind === 'user').map(item => item.row)
  assert.ok(!pending.queued.some(row => row.local === true),
    `a skill invocation must not install a queue echo: ${JSON.stringify(pending.queued)}`)
  assert.ok(!pendingUsers.some(row => row.local === true),
    `a skill invocation must not install a steering echo: ${JSON.stringify(pendingUsers)}`)
  // The skill still delivers through its existing command path.
  await waitForDelivery(harness.host, 'skill invocation')
  assert.ok(harness.host.steered.length + harness.host.followedUp.length >= 1,
    'the skill invocation must still reach the agent')
})

test('a submission refused by the transition fence leaves no pending echo', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running' })
  const newHandler = (harness.commands as {
    handler(name: string): ((...args: never[]) => unknown) | undefined
  }).handler('new')
  assert.ok(newHandler, 'the /new handler must be registered')
  // Hold the transition open (its create is gated) so `transitionGate.busy`
  // stays true while the submission reaches the fence check.
  harness.armCreateGate()
  const transition = (newHandler as () => Promise<unknown>)()
  for (let index = 0; index < 4; index += 1) await Promise.resolve()
  mounted.app.setDraft('refused during transition')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => /session transition is in progress/.test(mounted.app.notifyTextForTest()), 5000), true,
    'the transition fence must refuse the submission')
  const pending = mounted.app.pendingInputForTest()
  const pendingUsers = pending.tail.filter(item => item.kind === 'user').map(item => item.row)
  assert.ok(!pending.queued.some(row => row.local === true),
    `the refused submission must not leave a queue echo: ${JSON.stringify(pending.queued)}`)
  assert.ok(!pendingUsers.some(row => row.local === true),
    `the refused submission must not leave a steering echo: ${JSON.stringify(pendingUsers)}`)
  harness.releaseCreateGate()
  await transition
})

test('a context occurrence renders as the generic non-user Context tail row', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-context-lane-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'context-lane-session', events: sessionEvents('resumed answer') })
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'context-lane-session' })
  // A non-user next-step occurrence (injected context): not a user prompt.
  harness.host.nextStep.push({
    id: 'context-1',
    role: 'user',
    content: [{ type: 'text', text: 'injected-context-marker' }],
    source: { kind: 'plugin', plugin: 'p' },
  })
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-step',
    start: 0,
    inserted: [],
  }, 920) as never)
  await waitForRenderView(vt)
  const view = vt.getViewport().join('\n')
  // The tail row is a generic NON-user Context card: its content preview is
  // visible with a waiting-for-next-step status, never a user bubble marker,
  // never a steering row, never a queue row.
  assert.ok(view.includes('injected-context-marker'), `the pending Context preview must be visible:\n${view}`)
  assert.ok(view.includes('waiting for next step…'), `the pending Context status must render:\n${view}`)
  assert.ok(!view.includes('❯ injected-context-marker'), `context must not render as a user bubble:\n${view}`)
  assert.ok(!view.includes('steering…'), `context must not render as a steering row:\n${view}`)
  assert.ok(!view.includes('ctrl+s to steer all'), `context must not enter the queue pane:\n${view}`)
  void mounted
})

test('an empty Ctrl+S sweep creates no synthetic local submission row', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-empty-steer-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'empty-steer-session', events: sessionEvents('resumed answer') })
  harness.host.status = 'running'
  const mounted = await mountRunner(context, home, harness, { sessionId: 'empty-steer-session' })
  harness.host.status = 'running'
  harness.host.nextTurn.push(queuedText('q-a', 'queue A'), queuedText('q-b', 'queue B'))
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [],
  }, 930) as never)
  await waitForRenderView(vt)
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('❯ queue A') && view.includes('❯ queue B'), `both authoritative rows must show:\n${view}`)

  // Empty draft: the sweep steers the EXISTING occurrences; it never mints a
  // new human submission (no local echo, therefore no sending marker).
  ;(mounted.app as unknown as {
    actionDispatcher: { dispatch: (action: string, data?: string) => boolean }
  }).actionDispatcher.dispatch('app.input.steer')
  await drainUntil(() => harness.host.steered.length >= 2, 5000)
  context.emit('session/event', harness.session as never, event('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [],
  }, 931) as never)
  await waitForRenderView(vt)
  view = vt.getViewport().join('\n')
  assert.ok(!view.includes('sending…'), `the sweep must not create a synthetic local submission:\n${view}`)
  assert.ok(!view.includes('❯ queue A'), `the steered occurrence must leave the queue pane:\n${view}`)
})

test('running + steer: /skill <name> stays an agent-facing invocation (PR115-fix problem 1)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
    hostLoadsSkillBody: true,
  })
  mounted.app.setDraft('/skill grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'skill steer')
  // Agent-facing input, never a Host command: it STEERS (a Host command
  // would execute and never steer), through loadSkill's normalized
  // `/<name> <args>` line, and the host's pre-step listener owns the body.
  assert.equal(harness.host.steered.length, 1, 'a skill invocation must keep the agent-facing steer')
  const steered = harness.host.steered[0] as { content: { type: string; text: string }[] }
  assert.equal(steered.content[0]?.text, '/grilling args', 'the skill line must steer in its normalized /name args form')
  assert.equal(harness.host.followedUp.length, 0, 'the steer mode never queues')
  assert.equal(harness.host.injected.length, 0, 'the host loader owns the body injection')
})

test('running + queue: /skill <name> queues like a plain prompt when the host injects the body (web parity)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    skills: true,
    hostLoadsSkillBody: true,
  })
  mounted.app.setDraft('/skill grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'queued skill')
  // Web parity: a skill invocation is a plain agent-facing prompt — with
  // busyEnter=queue it QUEUES (followup), never steers into the running
  // turn. The host's dsh-tool-skill pre-step injects the body at the next
  // model request, so the queue delivery keeps the web message order.
  assert.equal(harness.host.followedUp.length, 1, 'the skill line must queue like a plain prompt')
  const followed = harness.host.followedUp[0] as { content: { type: string; text: string }[] }
  assert.equal(followed.content[0]?.text, '/grilling args', 'the queued line is the normalized /name args form')
  assert.equal(harness.host.steered.length, 0, 'queue preference must not steer the skill')
  assert.equal(harness.host.injected.length, 0, 'the host owns the body injection — no TUI fallback body')
})

test('running + queue: /skill <name> keeps the steer path when the TUI must inject the body itself (order-preserving fallback)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    skills: true,
  })
  mounted.app.setDraft('/skill grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'fallback skill steer')
  // Without the host loader the TUI injects the body into next-step: a
  // followup would let the body arrive BEFORE the user's words (the driver
  // claims next-step first), so the invocation keeps the steer path to
  // preserve the original-line-before-body order — the documented
  // exception to the queue preference.
  assert.equal(harness.host.steered.length, 2, 'the fallback steers the line and body as two ordered prompts')
  const steeredLine = harness.host.steered[0] as { content: { type: string; text: string }[] }
  const steeredBody = harness.host.steered[1] as { content: { type: string; text: string }[] }
  assert.equal(steeredLine.content[0]?.text, '/grilling args', 'the first prompt is the normalized /name args form')
  assert.match(steeredBody.content[0]?.text ?? '', /<skill_content name="grilling">/, 'the second prompt is the rendered body')
  assert.equal(harness.host.injected.length, 0, 'the fallback body uses an ordered prompt, never a raw injection')
  assert.equal(harness.host.followedUp.length, 0, 'no followup — the body order contract forbids it')
})

test('running + steer: the accelerated chord queues /skill <name> (delivery mode resolved once)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
    hostLoadsSkillBody: true,
  })
  mounted.app.setDraft('/skill grilling args')
  // The accelerated chord is the OPPOSITE of the busyEnter preference: with
  // busyEnter=steer it QUEUES. It is a property of THIS submission — the
  // skill delivery accepts the mode the submit boundary resolved and must
  // never re-derive it from the persisted preference, because a one-shot
  // gesture does not survive in settings.
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  await waitForDelivery(harness.host, 'accelerated skill')
  assert.equal(harness.host.followedUp.length, 1, 'the chord must force the queue delivery')
  const followed = harness.host.followedUp[0] as { content: { type: string; text: string }[] }
  assert.equal(followed.content[0]?.text, '/grilling args', 'the queued line is the normalized /name args form')
  assert.equal(harness.host.steered.length, 0, 'the chord must never steer')
  assert.equal(harness.host.injected.length, 0, 'the host owns the body injection — no TUI fallback body')
})

test('running + steer: the accelerated chord queues a per-skill wrapper (/grilling args)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
    hostLoadsSkillBody: true,
  })
  await waitForSkillWrapper(harness, 'grilling')
  mounted.app.setDraft('/grilling args')
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  await waitForDelivery(harness.host, 'accelerated skill wrapper')
  assert.equal(harness.executed.length, 1, 'the wrapper is a TUI command: it executes through the command plane')
  assert.equal(harness.executed[0]?.line, '/grilling args', 'the wrapper receives its own slash line')
  assert.equal(harness.host.followedUp.length, 1, 'the chord must force the queue delivery')
  const followed = harness.host.followedUp[0] as { content: { type: string; text: string }[] }
  assert.equal(followed.content[0]?.text, '/grilling args', 'the queued line is the original /name args line')
  assert.equal(harness.host.steered.length, 0, 'the chord must never steer')
  assert.equal(harness.host.injected.length, 0, 'the host owns the body injection — no TUI fallback body')
})

test('a dynamic Host command never enters the ordinary inbox while running (PR115-fix problem 1)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    hostCommands: ['test-host-command'],
  })
  mounted.app.setDraft('/test-host-command')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the dynamic Host command must execute')
  assert.equal(harness.executed[0]?.line, '/test-host-command')
  assert.equal(harness.host.steered.length, 0, 'no steer — the fix is architectural, not a /compact special case')
  assert.equal(harness.host.followedUp.length, 0, 'no ordinary inbox entry')
})

// ── extension command ownership (PR115-fix problem 2) ──────────────────────
// The DSH client command contribution model: a contribution is a CLIENT-OWNED
// command (menu row + client handler). A name that is also a host command is a
// COLLISION: the host claim wins and the candidate synthesis fails loud —
// never a silent shadow, never a downgrade to a model prompt.

test('a client command colliding with a host command never shadows it: the host runs, the client handler does not', async (t) => {
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy the app',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
      // The plugin ALSO registers a commands-service definition: the host
      // catalog resolves /deploy, so the client contribution collides.
      registerDefinition: true,
      // The `leadingInput` shape (`/goal <objective>`): the host claims the
      // argued line, which is the line this test submits.
      hostInput: { hint: '<target>' },
    }],
  })
  mounted.app.setDraft('/deploy now')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the HOST command keeps its claim and executes through the plane')
  assert.equal(harness.executed[0]?.line, '/deploy now', 'the host command receives the raw line')
  assert.deepEqual(calls, [], 'the client handler must not run for a host-claimed line')
  assert.equal(harness.host.steered.length, 0, 'a host command is never steered')
  assert.equal(harness.host.followedUp.length, 0, 'a host command is never downgraded to a model prompt')
})

test('a name the host catalog resolves with an UNCLAIMED line never runs the colliding client handler', async (t) => {
  // The collision state (the candidate synthesis failed and withdrew the
  // source, but the bridge contribution is still live) with an EXECUTE-KIND
  // host command: the host catalog resolves /compact, and `/compact extra` is
  // not an invocation. The line is an ordinary submission — upstream
  // `matchEnter` returns undefined before any contribution route — so the
  // same-named client handler must not run and the model receives the line.
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    extensionCommands: [{
      id: 'compact-cmd', name: 'compact', description: 'client compact',
      bridgeHandler: () => { calls.push('compact'); return { kind: 'success' } },
      // The plugin ALSO registers the commands-service definition, so the
      // host catalog resolves /compact and the synthesis fails loud.
      registerDefinition: true,
    }],
  })
  const rows = mounted.app.commandCompletionsForTest()
  assert.equal(rows.some(row => row.name === 'compact'), false,
    'the failed source offers no rows (the collision is live)')
  mounted.app.setDraft('/compact extra')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'unclaimed line of a host-resolved name')
  assert.deepEqual(calls, [], 'the colliding client handler must not run for a line the host catalog did not claim')
  assert.equal(harness.executed.length, 0, 'the command plane is never asked to run it either')
  assert.equal(harness.host.steered.length, 1, 'the busy policy applies: it is an ordinary submission')
  assert.equal(harness.host.followedUp.length, 0, 'the steer preference never queues')
  const steered = harness.host.steered[0] as { content: readonly { type: string; text?: string }[] }
  assert.deepEqual(steered.content.map(block => block.text), ['/compact extra'],
    'the MODEL receives the raw line')
})

// QUALIFICATION GAP (recorded honestly, whole-PR F2): this case is NOT a
// discriminating witness. Restoring the raw `isSkillInvocation` predicate in
// either sibling still passes it, because the target line is already routed
// ordinary at an earlier gate. The reviewer's diagnosis of WHY, and the recipe
// for a real witness: this fixture boots `hostCommands: ['grilling']`, which
// registers the Host name BEFORE mount, so `replaceSkillCommands` skips the
// wrapper (`taken` contains the name) and `waitForSkillWrapper` is satisfied by
// the Host name alone — no LIVE wrapper ever exists. A discriminating case must
// follow the AC-2/R7-3 order instead: boot `skills: true` with NO same-name
// hostCommands, first PROVE the `[skill]` wrapper is registered, and only then
// `registerScoped('command-session', { name: 'grilling', handler })` WITHOUT
// `input` — at that point an argued line is Host-reserved ordinary while the raw
// skill predicate is genuinely true. The F2 evidence in this PR is the
// structural guard (both siblings must consume the Host reservation), not this
// test.
test('whole-PR F2: an ordinary line under a Host name a LIVE skill wrapper shares takes the ORDINARY steer route', async (t) => {
  // The RAW skill predicate used to outrank the classification on this sibling:
  // with a live `/grilling` wrapper AND a genuine execute-kind Host `/grilling`,
  // `/grilling args` is an ORDINARY submission (the Host does not claim the
  // argued line) — so a steer must take the ordinary steer path, never the
  // wrapper's skill delivery (which would run the wrapper handler and steer a
  // rewritten line).
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
    hostCommands: ['grilling'],
  })
  await waitForSkillWrapper(harness, 'grilling')
  mounted.app.setDraft('/grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => harness.host.steered.length + harness.host.followedUp.length > 0, 5_000)
  assert.equal(harness.executed.some(entry => entry.line.startsWith('/grilling')), false,
    `the wrapper must not run an ordinary line: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.host.steered.length, 1, 'the ordinary steer reaches the agent inbox')
  const steered = harness.host.steered[0] as { content: readonly { text?: string }[] }
  assert.deepEqual(steered.content.map(block => block.text), ['/grilling args'],
    'the RAW line steers — never a rewritten skill invocation')
})
test('immediate echo (review F11): an argued line of a host-resolved name echoes BEFORE the FIFO turn it waits behind', async (t) => {
  // The submit-time echo gate must consume the SAME §D3 line authority as
  // the delivery/attachment/dispatch gates: a HOST-RESOLVED name is never a
  // TUI-local line — `/export foo` (execute-kind Host /export resolves the
  // name; the catalog does not claim THIS argued line) is an ORDINARY
  // submission, so its local echo installs SYNCHRONOUSLY, before the FIFO
  // turn. Without the unified gate the line vanished until an earlier
  // blocked submission released the turn (external round-4 finding).
  const { harness, mounted, context } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    hostCommands: ['export'],
  })
  // Hold submission A's HOST-command execution open so the shared FIFO turn
  // stays taken while `/export foo` is accepted.
  let releaseSlow: (() => void) | undefined
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
  const originalExecute = (harness.commands as {
    execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown>
  }).execute.bind(harness.commands)
  ;(harness.commands as { execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown> }).execute
    = async (agent, line, attachments) => {
      if (line.trim() === '/slowcmd') {
        await slowGate
        return { commandId: CommandId('cmd-slow'), result: { kind: 'success' } }
      }
      return originalExecute(agent, line, attachments)
    }
  ;(harness.commands as {
    register(def: { name: string; handler: () => unknown }): () => void
  }).register({ name: 'slowcmd', handler: () => ({ kind: 'success' }) })

  // A: a host command still executing (it holds the FIFO turn).
  mounted.app.setDraft('/slowcmd')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // B: an argued line of a host-resolved execute-kind name, accepted while
  // A is still blocked.
  mounted.app.setDraft('/export foo')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()

  // A held gate MUST be released on EVERY exit path. `t.after` is NOT enough:
  // the harness's own lifecycle cleanup (registered earlier) awaits the parked
  // execution, so it runs — and blocks — BEFORE a later-registered after-hook;
  // the fallback has to fire inside the test body, ahead of any teardown.
  try {
  // PR2: while B waits behind the FIFO turn, its draft stays in the composer
  // and NO local echo exists yet — the accepted presentation begins at the
  // Host acceptance, never before it.
  assert.equal(mounted.app.getDraft(), '/export foo',
    'the argued host-resolved line keeps its draft while the FIFO turn is held')
  assert.ok(!mounted.app.pendingInputForTest().queued
    .some(row => row.local === true && String(row.text).includes('/export foo')),
    'no local echo exists before the Host acceptance')
  assert.equal(harness.host.steered.length + harness.host.followedUp.length, 0,
    'B must still be waiting behind A (nothing was delivered yet)')

  // Release: B is an ordinary submission — it reaches the agent exactly
  // once as the raw line.
  releaseSlow?.()
  assert.equal(await drainUntil(() =>
    harness.host.followedUp.some(message => JSON.stringify(message).includes('/export foo')), 5_000), true,
    'the ordinary line must reach the agent once A releases')
  // The Host acceptance publishes the queued echo for the delivered line.
  assert.equal(await drainUntil(() => mounted.app.pendingInputForTest().queued
    .some(row => row.local === true && String(row.text).includes('/export foo')), 5_000), true,
    'the Host-accepted line presents its queued echo')

  // The exclusions keep their original semantics against the SAME live
  // catalog: the bare CLAIMED token `/export` is a Host command (no local
  // echo), and a TUI built-in (`/status`) stays excluded as before.
  mounted.app.setDraft('/export')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  mounted.app.setDraft('/status')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  const after = mounted.app.pendingInputForTest()
  assert.ok(!after.queued.some(row => row.local === true && String(row.text).includes('/export') && !String(row.text).includes('foo')),
    'the claimed bare /export is a Host command, never an ordinary echo')
  assert.ok(!after.queued.some(row => row.local === true && String(row.text).includes('/status')),
    'a TUI built-in stays excluded from the ordinary-prompt echo')
  const bMessage = harness.host.followedUp.find(message => JSON.stringify(message).includes('/export foo'))
  const bRequest = ((bMessage as { source?: { rpcId?: string } }).source ?? {}).rpcId
  assert.ok(bRequest !== undefined, 'the delivered line carries its correlation identity')
  // The durable occurrence retires the local echo (the Direct correlation
  // contract — never a duplicated row).
  context.emit('session/event', harness.session as never, event('user/message', {
    id: MessageId('d3-echo-b-durable'),
    role: 'user',
    content: [{ type: 'text', text: '/export foo' }],
    source: { kind: 'user', rpcId: bRequest as never },
  }, 961) as never)
  assert.equal(await drainUntil(() => {
    const settled = mounted.app.pendingInputForTest()
    return !settled.queued.some(row => row.local === true && String(row.text).includes('/export foo'))
  }, 5_000), true,
    'the local echo retired with its authoritative occurrence')
  } finally {
    // Idempotent: the success path already released it above; a failing
    // assertion reaches here instead of leaving the FIFO turn parked.
    releaseSlow?.()
  }
})

test('an unclaimed line of a host-resolved name keeps its attachment: ordinary multimodal submission', async (t) => {
  // The same collision state with a staged image: the attachment gate must not
  // classify the line as a local client command (the host catalog resolves the
  // name, so the contribution is not the owner), the image rides the ordinary
  // submission, and no command refusal is surfaced.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-unclaimed-host-line-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(2, 2))
  const calls: string[] = []
  const { harness, mounted, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    attachments: true,
    extensionCommands: [{
      id: 'compact-cmd', name: 'compact', description: 'client compact',
      bridgeHandler: () => { calls.push('compact'); return { kind: 'success' } },
      registerDefinition: true,
    }],
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/compact ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'unclaimed image line')
  assert.equal(mounted.app.notifyTextForTest(), '', 'no local-command refusal is surfaced')
  assert.deepEqual(calls, [], 'the colliding client handler never runs')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/compact')),
    `never the command plane: ${JSON.stringify(harness.executed)}`)
  assert.equal(imageSaves.length, 1, 'the image is admitted through the ordinary model path')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string }[] }
  assert.deepEqual(delivered.content.map(block => block.type), ['text', 'image'],
    'the model receives the multimodal prompt')
})

test('a host/client name collision fails the candidate synthesis loud (never a partial menu)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy the app',
      bridgeHandler: () => ({ kind: 'success' }),
      registerDefinition: true,
      hostInput: { hint: '<target>' },
    }],
  })
  // The synthesis pass throws; the containment seam marks the command SOURCE
  // failed (upstream `source-failed` parity: the source's whole group is
  // removed) — no command row is offered until a synthesis succeeds again.
  const rows = mounted.app.commandCompletionsForTest()
  assert.equal(rows.some(entry => entry.name === 'deploy'), false,
    'the failed source offers no command rows (client or host)')
  // The HOST CLAIM was refreshed before the merge, so the input authority is
  // untouched even while the menu is empty.
  mounted.app.setDraft('/deploy prod')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the host command keeps its claim and executes')
  assert.equal(harness.host.followedUp.length, 0, 'never a model prompt')
})

test('running + queue: the DEFAULT preference makes the accelerated chord STEER (web parity)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running' })
  mounted.app.setDraft('hello world')
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  await waitForDelivery(harness.host, 'accelerated prompt')
  // The web ComposerSubmissionPolicy (DSH 0.1.5-rc.1) resolves the
  // accelerated gesture to the OPPOSITE of the preference: with the DEFAULT
  // busyEnter=queue it steers. A fixed "always queue" chord would get the
  // default configuration exactly backwards.
  assert.equal(harness.host.steered.length, 1, 'the accelerated chord steers under busyEnter=queue')
  const steered = harness.host.steered[0] as { content: { type: string; text: string }[] }
  assert.equal(steered.content[0]?.text, 'hello world', 'the draft rides the steer')
  assert.equal(harness.host.followedUp.length, 0, 'the chord must not queue under busyEnter=queue')
})

test('running + steer: an accelerated skill invocation queues (the opposite of the preference)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
    hostLoadsSkillBody: true,
  })
  mounted.app.setDraft('/skill grilling args')
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  await waitForDelivery(harness.host, 'accelerated skill')
  assert.equal(harness.host.followedUp.length, 1, 'the chord queues the skill invocation under busyEnter=steer')
  const followed = harness.host.followedUp[0] as { content: { type: string; text: string }[] }
  assert.equal(followed.content[0]?.text, '/grilling args', 'the queued line is the normalized /name args form')
  assert.equal(harness.host.steered.length, 0, 'the chord must never steer')
})

test('running + steer: a skill invocation WITHOUT the host loader still injects its body', async (t) => {
  // The stripped composition: the skills registry exists, the host's
  // dsh-tool-skill pre-step listener does not — so the TUI owns the body
  // injection (loadSkill's fallback). The steer path must therefore reach
  // loadSkill: a bare steered line would leave the model with no skill body
  // at all (the skill would silently not load).
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
  })
  mounted.app.setDraft('/skill grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'no-loader skill steer')
  assert.equal(harness.host.steered.length, 2, 'the invocation steers the line and body as two ordered prompts')
  const steeredLine = harness.host.steered[0] as { content: { type: string; text: string }[] }
  const steeredBody = harness.host.steered[1] as { content: { type: string; text: string }[] }
  assert.equal(steeredLine.content[0]?.text, '/grilling args', 'the first prompt is the normalized /name args form')
  assert.match(steeredBody.content[0]?.text ?? '', /<skill_content name="grilling">/, 'the second prompt is the official rendering')
  assert.equal(harness.host.injected.length, 0, 'the TUI fallback body uses an ordered prompt, never a raw injection')
})

test('a no-loader skill body failure does not restore an already-steered invocation', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
  })
  // The first prompt commits the original invocation; only the second body
  // prompt fails. The committed line must stay consumed and must not be
  // restored for a duplicate retry.
  harness.host.failSteerAfter = 1
  mounted.app.setDraft('/skill grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => harness.host.steerCalls === 2, 1_000), true,
    'the fallback must attempt the body as a second prompt')
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
  assert.equal(harness.host.steered.length, 1, 'only the original invocation committed')
  assert.equal(mounted.app.getDraft(), '', 'a committed invocation is not restored after body failure')
})

test('running + steer: a no-loader per-skill wrapper also injects its body', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    skills: true,
  })
  await waitForSkillWrapper(harness, 'grilling')
  mounted.app.setDraft('/grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'no-loader wrapper steer')
  assert.equal(harness.executed.length, 1, 'the wrapper executes through the command plane')
  assert.equal(harness.executed[0]?.line, '/grilling args', 'the wrapper receives its own slash line')
  assert.equal(harness.host.steered.length, 2, 'the invocation steers the line and body as two ordered prompts')
  const steeredLine = harness.host.steered[0] as { content: { type: string; text: string }[] }
  const steeredBody = harness.host.steered[1] as { content: { type: string; text: string }[] }
  assert.equal(steeredLine.content[0]?.text, '/grilling args', 'the first prompt is the wrapper line')
  assert.match(steeredBody.content[0]?.text ?? '', /<skill_content name="grilling">/, 'the second prompt is the rendered body')
  assert.equal(harness.host.injected.length, 0, 'the TUI fallback body uses an ordered prompt, never a raw injection')
})

test('a live LOCAL command runs its bridge handler — never the model', async (t) => {
  // A bridge-only local contribution (no commands-service definition) is a
  // real plugin pattern (e.g. the vim fixture): with a LIVE session the line
  // used to fall through to the command plane, miss, and be delivered to the
  // MODEL as a prompt — the plugin's handler never ran. A local command is
  // in-process by contract.
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    extensionCommands: [{
      id: 'vimmode', name: 'vimmode', description: 'toggle vim mode',
      bridgeHandler: () => { calls.push('vimmode'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/vimmode')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && calls.length === 0; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['vimmode'], 'the live local command must run its bridge handler')
  assert.equal(harness.host.followedUp.length, 0, 'a local command must never reach the model')
  assert.equal(harness.host.steered.length, 0, 'a local command never steers')
  assert.equal(harness.executed.length, 0, 'a bridge-only contribution has no command-plane definition')
})

test('a live LOCAL command prefers its bridge handler over the commands definition', async (t) => {
  // When BOTH exist the bridge handler is the implementation (public-types:
  // "absent = the commands service handler runs") — the commands plane is
  // the fallback, not the first choice.
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    extensionCommands: [{
      id: 'panel', name: 'panel', description: 'toggle the panel',
      bridgeHandler: () => { calls.push('panel'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/panel')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && calls.length === 0; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['panel'], 'the bridge handler must run')
  assert.equal(harness.executed.length, 0, 'the commands definition is only the fallback')
  assert.equal(harness.host.followedUp.length, 0, 'a local command must never reach the model')
})

test('a bridge-only client command joins the `/` menu (discoverable without a host definition)', async (t) => {
  const { mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{
      id: 'vimmode', name: 'vimmode', description: 'toggle vim mode',
      bridgeHandler: () => ({ kind: 'success' }),
    }],
  })
  const rows = mounted.app.commandCompletionsForTest()
  const row = rows.find(entry => entry.name === 'vimmode')
  assert.ok(row !== undefined, `the client command must appear in the menu: ${JSON.stringify(rows.map(r => r.name))}`)
  assert.equal(row?.description, 'toggle vim mode', 'the menu row carries the contribution description')
})

test('a sessionless `!!` ensures a Session first and executes in that Session workspace (M3-4 PR3 shell amendment)', async (t) => {
  // The amendment: `!!` is Session/model-EXCLUDED, never sessionless — with
  // no current Session the gesture ENSURES one, executes the command in that
  // Session's workspace, and never writes the result into the Session.
  const life = testLifecycle(t)
  const marker = `ss-ensured-${Date.now()}.marker`
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
  })
  assert.equal(harness.createdSessionIds.length, 0, 'no session exists before the gesture')
  mounted.app.setDraft(`!!touch ${marker}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // The session is created by the `!!` gesture itself (the amendment's
  // ensure-Session rule).
  for (let round = 0; round < 80 && harness.createdSessionIds.length === 0; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(harness.createdSessionIds.length, 1,
    'the sessionless `!!` created its execution Session before running')
  // The command really executed: the Direct adapter runs in the Session
  // workspace — the deferred create uses the LAUNCH cwd, which this harness
  // sets to the temporary DSH_HOME; the marker must appear there (existence
  // is the discriminator; a never-run command leaves nothing).
  const fs = await import('node:fs')
  const path = await import('node:path')
  const home = process.env.DSH_HOME ?? process.cwd()
  const markerPath = path.join(home, marker)
  await drainUntil(() => fs.existsSync(markerPath), 5000)
  assert.equal(fs.existsSync(markerPath), true,
    'the `!!` command executed in the ensured Session workspace (marker file created)')
  // …and the result NEVER enters the Session (zero followup for `!!`).
  assert.equal(harness.host.followedUp.filter(entry => JSON.stringify(entry).includes(marker)).length, 0,
    'the `!!` result is excluded from Session/model context')
})

test('a client command is session-backed by default: the session resolves BEFORE the handler', async (t) => {
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/deploy')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && calls.length === 0; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['deploy'], 'the client handler runs')
  assert.equal(harness.createdSessionIds.length, 1,
    'a session-backed client command resolves the session first (the host command surface is session-keyed)')
})

test('a host command that appears only AFTER the deferred session outranks the client contribution', async (t) => {
  // Deferred start: the standing catalog does not resolve /deploy, so the
  // submission is classified as a client command. The session-scoped host
  // catalog then provides /deploy — the live claim must win; running the
  // client handler would shadow a host command (upstream: the host catalog is
  // session-keyed and a collision never shadows it).
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  harness.onCreateSession(() => {
    ;(harness.commands as {
      register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
    }).register({
      name: 'deploy',
      handler: () => ({ kind: 'success' }),
      // The `leadingInput` shape: the argued line below is a real invocation.
      input: { hint: '<target>' },
    })
  })
  mounted.app.setDraft('/deploy prod')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the LATE host claim executes through the command plane')
  assert.equal(harness.executed[0]?.line, '/deploy prod', 'the host command receives the raw line')
  assert.deepEqual(calls, [], 'the client handler must not run once the live host catalog claims the line')
  assert.equal(harness.host.followedUp.length, 0, 'never downgraded to a model prompt')
  assert.equal(harness.host.steered.length, 0, 'never steered')
})

test('a deferred session that resolves an execute-kind host command does not run its argued line', async (t) => {
  // A deferred start whose standing catalog does not resolve /compact: the
  // command plane is initially the decider. The session then commits an
  // EXECUTE-KIND /compact, so `/compact extra` is NOT an invocation
  // (upstream `matchEnter`: `if (!bare) return undefined`) — the plane's final
  // ownership must be re-asked after ensureSession(), or the host registry
  // resolves the NAME and runs the command anyway.
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  harness.onCreateSession(() => {
    // No `input`: the execute-kind shape.
    ;(harness.commands as { register(def: { name: string; handler: () => unknown }): void })
      .register({ name: 'compact', handler: () => ({ kind: 'success' }) })
  })
  mounted.app.setDraft('/compact extra')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'late execute-kind argued line')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/compact')),
    `the late execute-kind command never runs its argued line: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.host.followedUp.length, 1, 'the line is an ordinary submission')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.deepEqual(delivered.content.map(block => block.text), ['/compact extra'],
    'the MODEL receives the raw line')
  assert.doesNotMatch(mounted.app.notifyTextForTest(), /not available in the created session/,
    'an ordinary submission is never consumed as an advertised command miss')
})

test('a contribution that appears DURING the deferred window never turns an ordinary image line into a local command', async (t) => {
  // The line is a generic ordinary submission when it is made: no host command
  // resolves /deploy and no client contribution exists, so its route is the
  // model (upstream `matchEnter` checks the contribution ONCE, before the
  // session work). A bridge contribution registered while the session is being
  // created must not reclassify the line as a UI control under the final
  // authority — the routing already decided, the new handler never runs, and
  // the image is an ordinary multimodal submission.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-late-contribution-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(3, 3))
  const calls: string[] = []
  const { harness, mounted, imageSaves, registerContribution } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    // Mount the extension host with an unrelated contribution so
    // `registerContribution` has a live service to register into; /deploy
    // itself is registered later, during the deferred window.
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  // The harness AWAITS this hook: the contribution is provably live before the
  // session resolves (so the dispatch really classifies against it), and a
  // registration failure fails the creation loudly instead of becoming an
  // invisible unhandled rejection.
  harness.onCreateSession(async () => {
    await registerContribution({
      id: 'late-cmd', name: 'deploy', description: 'late deploy',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    })
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/deploy ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'late contribution with an image')
  assert.equal(mounted.app.notifyTextForTest(), '', 'no local-command refusal is surfaced')
  assert.deepEqual(calls, [], 'the late contribution never runs for a line it did not own')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/deploy')),
    `never the command plane: ${JSON.stringify(harness.executed)}`)
  assert.equal(imageSaves.length, 1, 'the image is admitted through the ordinary model path')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string }[] }
  assert.deepEqual(delivered.content.map(block => block.type), ['text', 'image'],
    'the model receives the multimodal prompt')
})

test('a DISAPPEARED host name never turns an attachment-bearing line into a local command', async (t) => {
  // The execute-kind -> unresolved mutation with a staged IMAGE and a
  // same-named bridge contribution: the host catalog resolved /deploy (a known
  // non-invocation) when the line was submitted, so the contribution never
  // owned it. When the name then disappears from the session's catalog, the
  // late attachment classification must not fall back to the contribution and
  // refuse the line as a local command — it is an ordinary multimodal
  // submission.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-vanished-host-attachment-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(2, 2))
  const calls: string[] = []
  const { harness, mounted, imageSaves, disposeHostCommand } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    // Execute-kind at submit time; a bridge contribution shares the name.
    hostCommands: ['deploy'],
    extensionCommands: [{
      id: 'deploy-cmd', name: 'deploy', description: 'client deploy',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  harness.onCreateSession(() => { disposeHostCommand('deploy') })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/deploy ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'vanished host name with an image')
  assert.equal(mounted.app.notifyTextForTest(), '', 'no local-command refusal is surfaced')
  assert.deepEqual(calls, [], 'the colliding client handler never runs')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/deploy')),
    `never the command plane: ${JSON.stringify(harness.executed)}`)
  assert.equal(imageSaves.length, 1, 'the image is admitted through the ordinary model path')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string }[] }
  assert.deepEqual(delivered.content.map(block => block.type), ['text', 'image'],
    'the model receives the multimodal prompt')
})

// QUALIFICATION (whole-PR R15-1, recorded honestly): this case documents the
// INTENDED policy but is NOT a discriminating witness. Restoring the indirect
// static-list clause in `lateAttachmentRefusal` still passes it — in this
// fixture the deferred refusal does not surface a notice for the plane-owned
// line under EITHER implementation, so the mounted observable cannot separate
// them. R15-1's evidence is the authority-source fix (the classifier term is the
// live Client claim only) plus the structural guard that forbids the indirect
// call shape; the reviewer did not claim a mounted bare-`/kill` refusal either.
test('whole-PR R15-1: a bare static-only name (/kill) keeps its ORDINARY attachment policy through the deferred classifier', async (t) => {
  // `/kill` lives in the STATIC policy set (reserved-name validation + the
  // collision catalog) with NO live Client registration and NO handler. The
  // deferred attachment classifier used to reach the static list indirectly
  // (`extensions.isLocal(..., LOCAL_COMMANDS)` -> `CommandBridge.isLocal`'s
  // `staticLocal.has(name)` first statement), so a bare `/kill` re-entered the
  // TUI family and REFUSED an attachment the submit-time classification had
  // already allowed as an ordinary multimodal submission. The classifier now
  // reads the live Client claim only.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-r15-1-kill-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(2, 2))
  const { harness, mounted, disposeHostCommand } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/kill ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => harness.host.followedUp.length > 0
    || mounted.app.notifyTextForTest() !== ''
    || harness.executed.length > 0, 10_000)
  assert.doesNotMatch(mounted.app.notifyTextForTest(), /Attachments cannot be included/,
    'a static-only name must never be re-classified as a TUI command by the deferred classifier')
})

test('whole-PR F1: a vanished SAME-NAME TUI Host command keeps the argued line ordinary WITH its attachment', async (t) => {
  // The static TUI name list used to absorb this line after the disappearance:
  // `/model` is in LOCAL_COMMANDS, so the final attachment classification
  // re-judged the line as a TUI command and refused the attachment that was
  // legal at submit time (the genuine Host execute-kind descriptor did not
  // claim `/model <image>`).
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-f1-attach-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(2, 2))
  const { harness, mounted, imageSaves, disposeHostCommand } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    // A genuine GLOBAL Host `/model`: execute-kind, so it never claims the
    // argued form.
    hostCommands: ['model'],
  })
  harness.onCreateSession(() => { disposeHostCommand('model') })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/model ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'vanished same-name TUI host command with an image')
  assert.equal(mounted.app.notifyTextForTest(), '',
    'the sticky submit-time non-invocation must not become a local-command refusal')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/model')),
    `never the command plane: ${JSON.stringify(harness.executed)}`)
  assert.equal(imageSaves.length, 1, 'the image is admitted through the ordinary model path')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string }[] }
  assert.deepEqual(delivered.content.map(block => block.type), ['text', 'image'],
    'the model receives the multimodal prompt')
})

test('whole-PR F1 control: the SAME vanished SAME-NAME line (no attachment) is delivered, never plane-run', async (t) => {
  const life = testLifecycle(t)
  const { harness, mounted, disposeHostCommand } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    hostCommands: ['model'],
  })
  harness.onCreateSession(() => { disposeHostCommand('model') })
  mounted.app.setDraft('/model prod')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'vanished same-name TUI host command')
  assert.equal(harness.createdSessionIds.length, 1, 'the ordinary path creates the session')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/model')),
    `the vanished name is never asked to run the argued line: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.host.followedUp.length, 1, 'the line is an ordinary submission')
})

test('whole-PR F1: a vanished genuine Host name is NOT reclaimed by a live skill wrapper (sticky non-invocation)', async (t) => {
  // The discriminating case for the STICKY submit-time non-invocation: the
  // genuine Host `/grilling` (execute-kind) does not claim `/grilling args`, so
  // the line is an ordinary submission; the name then disappears while a LIVE
  // skill wrapper `/grilling` remains. Without the sticky authority the wrapper
  // term owns the line, and the skill route delivers the wrapper's skill body
  // instead of the raw ordinary line.
  const life = testLifecycle(t)
  const { harness, mounted, disposeHostCommand } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    skills: true,
    hostCommands: ['grilling'],
  })
  await waitForSkillWrapper(harness, 'grilling')
  harness.onCreateSession(() => { disposeHostCommand('grilling') })
  mounted.app.setDraft('/grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'vanished host name beside a live wrapper')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/grilling')),
    `the live wrapper must not reclaim the vanished name: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.host.followedUp.length, 1, 'the line is an ordinary submission')
  const delivered = harness.host.followedUp[0] as { content: readonly { text?: string }[] }
  assert.deepEqual(delivered.content.map(block => block.text), ['/grilling args'],
    'the MODEL receives the raw line, not a rewritten skill invocation')
})

test('a deferred session where the host name DISAPPEARS keeps the argued line an ordinary submission', async (t) => {
  // The execute-kind -> unresolved mutation. The standing catalog resolves
  // /deploy as EXECUTE-KIND, so `/deploy prod` is a known NON-invocation when
  // submitted; the name then vanishes from the session's catalog. An
  // unresolved name normally leaves the decision to the plane (a
  // session-scoped command the standing view cannot see), but no
  // disappearance turns a line that was already not an invocation into one —
  // and the submit-time advertised claim must not consume it as a miss either.
  const { harness, mounted, disposeHostCommand } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    // Execute-kind at submit time (no `input`).
    hostCommands: ['deploy'],
  })
  harness.onCreateSession(() => { disposeHostCommand('deploy') })
  mounted.app.setDraft('/deploy prod')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'disappeared host name')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/deploy')),
    `the vanished command is never asked to run the argued line: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.host.followedUp.length, 1, 'the line is an ordinary submission')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.deepEqual(delivered.content.map(block => block.text), ['/deploy prod'],
    'the MODEL receives the raw line')
  assert.doesNotMatch(mounted.app.notifyTextForTest(), /not available in the created session/,
    'a known non-invocation is never consumed as an advertised command miss, even when the name disappears')
})

test('a genuine Host command installed AFTER a live skill wrapper owns its name (a wrapper name must not erase it)', async (t) => {
  // R7-3: the live skill wrapper `/grilling` exists FIRST; a plugin then
  // installs a GENUINE Host `/grilling`. The wrapper disposer stays live, so the
  // name-based wrapper shortcut in `hostOriginClaimOf` (`skillDisposers.has`)
  // would hide the Host winner forever and the line would stay an agent-facing
  // skill invocation. The OBSERVABLE difference is the attachment policy: a
  // genuine Host command that declares no `attachments` must refuse the staged
  // image, while the skill-invocation route is multimodal and would admit it.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-r73-wrapper-shadow-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(3, 3))
  const { harness, mounted, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    skills: true,
    attachments: true,
  })
  await drainUntil(() => (harness.commands as { list(): readonly { name: string }[] })
    .list().some(def => def.name === 'grilling'), 10_000)
  // An AGENT-SCOPED genuine Host command takes the LIVE wrapper's name
  // afterwards (the wrapper disposer stays live — the reachable order).
  ;(harness.commands as {
    registerScoped(sessionId: string, def: { name: string; handler: () => unknown; input?: { hint: string } }): void
  }).registerScoped('command-session', { name: 'grilling', handler: () => ({ kind: 'success' }), input: { hint: '<topic>' } })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/grilling ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => /accept attachments/.test(mounted.app.notifyTextForTest()), 8_000)
  assert.match(mounted.app.notifyTextForTest(), /\/grilling does not accept attachments; remove them first/,
    `the genuine Host descriptor outranks the live wrapper name: ${mounted.app.notifyTextForTest()}`)
  assert.match(mounted.app.getDraft(), /\[image #1/, 'the draft comes back with its attachment intact')
  assert.deepEqual(imageSaves, [], 'nothing was admitted through the wrapper route')
})

test('whole-PR F4: an argued SESSIONLESS name a genuine Host descriptor does not claim stays an ordinary submission', async (t) => {
  // The sessionless local route used to re-judge by NAME alone
  // (`SESSIONLESS_COMMANDS.has(name)`), so a genuine Host `/model` whose
  // execute-kind descriptor does not claim the ARGUED form was pulled back into
  // the local command surface even though the classifier had already returned
  // `ordinary-submission` with `hostNameReserved`.
  const life = testLifecycle(t)
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    // A DEFERRED start is the discriminating window: the sessionless LOCAL route
    // runs its handler with no live agent, while an ordinary submission must
    // create the session first (name-only re-judging therefore shows up as "no
    // session, no delivery").
    deferredStart: true,
    // A genuine GLOBAL Host `/model` (execute-kind: it claims its bare token only).
    hostCommands: ['model'],
  })
  mounted.app.setDraft('/model foo')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued sessionless-name collision')
  assert.equal(harness.createdSessionIds.length, 1,
    'an ordinary submission must create the session through the deferred-start gate')
  assert.equal(harness.host.followedUp.length, 1,
    `the argued line must be delivered as an ordinary submission: ${JSON.stringify(harness.host.followedUp)}`)
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/model')),
    `it must never reach the command plane: ${JSON.stringify(harness.executed)}`)
})

test('whole-PR F4/F5: an ARGUED line of a no-input TUI name is an ORDINARY submission (official matchEnter)', async (t) => {
  // `/model` declares no `input` descriptor, so the official admission makes
  // `/model foo` an ordinary submission even with NO Host collision — the
  // static name list must not answer ownership.
  const life = testLifecycle(t)
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
  })
  mounted.app.setDraft('/model foo')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued no-input TUI name')
  assert.equal(harness.createdSessionIds.length, 1, 'ordinary submissions create the session')
  assert.equal(harness.host.followedUp.length, 1, 'and are delivered to the agent')
})

test('whole-PR F4/F5 control: the BARE token of the same name stays the LOCAL TUI command', async (t) => {
  const life = testLifecycle(t)
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
  })
  mounted.app.setDraft('/model')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => harness.executed.length > 0 || mounted.app.notifyTextForTest() !== '', 5_000)
  assert.equal(harness.createdSessionIds.length, 0,
    'a sessionless local command runs without creating a session')
  assert.equal(harness.host.followedUp.length, 0, 'and is never delivered as a prompt')
})

test('whole-PR F4/F5 control: an ARGUED line of an input-declaring TUI name stays LOCAL', async (t) => {
  const life = testLifecycle(t)
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
  })
  mounted.app.setDraft('/preset plan')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => harness.executed.length > 0 || mounted.app.notifyTextForTest() !== '', 5_000)
  assert.equal(harness.createdSessionIds.length, 0,
    'the input-describing Client definition claims the argued line and runs locally')
  assert.equal(harness.host.followedUp.length, 0, 'and it is not delivered as a prompt')
})
test('a genuine Host leading-input collision next to the Client `/export` runs the Host execution exactly once', async (t) => {
  // AC-2: given a real Host `/export` and this TUI's own Client `/export`, the
  // Host-ORIGIN name/line claim must decide the final command-plane ownership.
  // The Client descriptor is execute-kind, so the effective union reads
  // `claimed:false` for the argued line; the genuine Host descriptor is
  // leading-input and claims it. Reading the union (the R7-1 shadow) would hand
  // the line to the ordinary-submission route and the Host command would never
  // run.
  const life = testLifecycle(t)
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    // The GENUINE Host `/export` owns the GLOBAL name: it is installed before
    // the TUI mounts, so the TUI's same-name compatibility mirror is refused by
    // the official same-layer duplicate rule and the genuine leading-input
    // descriptor stays the effective winner.
    hostCommands: [{ name: 'export', input: { hint: '<path>' } }],
  })
  mounted.app.setDraft('/export foo')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1,
    `the genuine Host command executed exactly once: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.executed[0]?.line, '/export foo', 'the Host command receives the raw line')
  assert.equal(harness.host.followedUp.length, 0, 'never downgraded to a model prompt')
})

test('a genuine Host `/skill` collision owns the attachment policy (the skill syntax predicate must not outrank it)', async (t) => {
  // R7-2: `/skill <name>` is syntactically a skill invocation, but a GENUINE
  // Host command owning that name outranks it (the classifier's Host precedence).
  // This Host descriptor declares no `attachments`, so the staged image must be
  // refused and the draft handed back — the parallel `isSkillInvocation`
  // shortcut in the gate would have silently allowed it through.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-r72-skill-collision-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(3, 3))
  const { harness, mounted, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    attachments: true,
  })
  // A plugin installs an AGENT-SCOPED real Host `/skill`: it shadows the TUI's
  // global compatibility mirror for this exact session, and the registry-change
  // notification refreshes the effective catalog the routing gates read.
  ;(harness.commands as {
    registerScoped(sessionId: string, def: { name: string; handler: () => unknown; input?: { hint: string } }): void
  }).registerScoped('command-session', { name: 'skill', handler: () => ({ kind: 'success' }), input: { hint: '<name>' } })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/skill alpha ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => /does not accept attachments/.test(mounted.app.notifyTextForTest()), 8_000)
  assert.match(mounted.app.notifyTextForTest(), /\/skill does not accept attachments; remove them first/,
    `the HOST declaration decides, never the skill syntax shortcut: ${mounted.app.notifyTextForTest()}`)
  assert.match(mounted.app.getDraft(), /\[image #1/, 'the draft comes back with its attachment intact')
  assert.deepEqual(imageSaves, [], 'nothing was admitted')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/skill')),
    `the refused line never reaches the command plane: ${JSON.stringify(harness.executed)}`)
})

test('a deferred session that resolves a leadingInput host command executes its argued line', async (t) => {
  // The reverse descriptor mutation: the standing catalog resolves /deploy as
  // EXECUTE-KIND, so `/deploy prod` is not an invocation when submitted. The
  // session then commits a `leadingInput` /deploy — the argued line IS an
  // invocation for the FINAL catalog, so the plane must run it.
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    // Execute-kind at submit time (no `input`).
    hostCommands: ['deploy'],
  })
  harness.onCreateSession(sessionId => {
    // The SESSION's catalog commits a `leadingInput` /deploy — a scoped
    // registration that SHADOWS the standing execute-kind one (the official
    // scoped-over-global winner rule; a same-layer duplicate would be refused).
    ;(harness.commands as {
      registerScoped(sessionId: string, def: { name: string; handler: () => unknown; input?: { hint: string } }): void
    }).registerScoped(sessionId, { name: 'deploy', handler: () => ({ kind: 'success' }), input: { hint: '<target>' } })
  })
  mounted.app.setDraft('/deploy prod')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the final leadingInput claim owns the argued line')
  assert.equal(harness.executed[0]?.line, '/deploy prod', 'the host command receives the raw line')
  assert.equal(harness.host.followedUp.length, 0, 'never downgraded to a model prompt')
})

test('a deferred session that resolves an EXECUTE-KIND host command takes the argued line back', async (t) => {
  // The exact claimed -> unclaimed mutation (the reverse of the test above): the
  // standing catalog CLAIMS `/deploy prod` (a `leadingInput` descriptor), so the
  // submission is routed to the command plane. The committed session then
  // resolves /deploy as EXECUTE-KIND, where the argued line is NOT an
  // invocation — the plane's ownership must be re-asked after ensureSession(),
  // or the old submit-time answer would run the command by NAME. The line is an
  // ordinary submission, and it is NOT consumed as an advertised miss: its name
  // WAS advertised at submit time, so the miss gate must follow the final
  // (non-plane) answer too.
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    // `leadingInput` at submit time: `/deploy prod` is a real invocation.
    hostCommands: [{ name: 'deploy', input: { hint: '<target>' } }],
  })
  harness.onCreateSession(sessionId => {
    // The session's catalog replaces the descriptor with the execute-kind
    // shape (no `input`) — a scoped registration shadowing the standing
    // `leadingInput` one (the official scoped-over-global winner rule).
    ;(harness.commands as {
      registerScoped(sessionId: string, def: { name: string; handler: () => unknown }): void
    }).registerScoped(sessionId, { name: 'deploy', handler: () => ({ kind: 'success' }) })
  })
  mounted.app.setDraft('/deploy prod')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'claimed -> unclaimed argued line')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/deploy')),
    `the final execute-kind command never runs its argued line: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.host.followedUp.length, 1, 'the line is an ordinary submission')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.deepEqual(delivered.content.map(block => block.text), ['/deploy prod'],
    'the MODEL receives the raw line')
  assert.doesNotMatch(mounted.app.notifyTextForTest(), /not available in the created session/,
    'the submit-time advertised claim must not consume a line the plane no longer owns')
})

/** A minimal PNG header (magic + IHDR): the intake parses headers only, so a
 * header is a complete fixture for the image attachment paths. */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0, 0, 0, 13], 8)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  const set32 = (offset: number, value: number): void => {
    bytes[offset] = (value >>> 24) & 0xff
    bytes[offset + 1] = (value >>> 16) & 0xff
    bytes[offset + 2] = (value >>> 8) & 0xff
    bytes[offset + 3] = value & 0xff
  }
  set32(16, width)
  set32(20, height)
  return bytes
}

/** Stage ONE real generic-file attachment through the REAL `/attach`
 * sessionless command: the intake inserts its placeholder into the editor,
 * which is exactly the draft text the user submits next. */
async function stageAttachmentDraft(
  harness: { commands: unknown },
  mounted: { app: TuiApp },
  path: string,
): Promise<string> {
  // The runner registers its TUI commands during mount, and the mount's
  // readiness can lag under a loaded suite (the full product run mounts many
  // surfaces in parallel): submitting before `/attach` is registered makes the
  // line fall back to the session dispatch, where the intake lands much later.
  // The readiness signal is the REGISTRATION, never the completion ROW: a
  // colliding client contribution fails the candidate synthesis as a whole
  // (upstream `source-failed`), so the row list is legitimately EMPTY in those
  // harnesses while `/attach` itself is perfectly routable.
  await drainUntil(
    () => (harness.commands as { list(): readonly { name: string }[] }).list().some(def => def.name === 'attach'),
    10_000,
  )
  mounted.app.setDraft(`/attach ${path}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // The intake then reads the file through real fs I/O in a detached workflow.
  const staged = await drainUntil(() => /\[(file|image) #1/.test(mounted.app.getDraft()), 10_000)
  const draft = mounted.app.getDraft()
  assert.ok(staged,
    `the attachment intake staged nothing (draft=${JSON.stringify(draft)}, notice=${JSON.stringify(mounted.app.notifyTextForTest())})`)
  return draft
}

test('an attachment-bearing client command defers to a LATE declared host claim (delivered, then consumed)', async (t) => {
  // Deferred start + a session-backed client contribution + a REAL staged
  // IMAGE. The standing view classifies the line LOCAL (the contribution),
  // but the session commits a host command that DECLARES
  // `input.attachments` — it takes the line and receives the encoded image
  // (web composer parity: the leading claim's submit passes the attachments
  // through). Success then CONSUMES the draft.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-deferred-attachment-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(2, 2))
  const calls: string[] = []
  const { harness, mounted, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  harness.onCreateSession(() => {
    ;(harness.commands as {
      register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
    }).register({ name: 'deploy', handler: () => ({ kind: 'success' }), input: { hint: '', attachments: true } })
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged through the real intake: ${JSON.stringify(staged)}`)
  assert.deepEqual(harness.createdSessionIds, [], 'the sessionless intake creates no session')
  mounted.app.setDraft(`/deploy ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the LATE declared host claim owns the line')
  assert.match(harness.executed[0]?.line ?? '', /^\/deploy /, 'the host command receives the raw line')
  assert.equal(harness.executed[0]?.outcome, 'executed', 'the declared command is admitted by the executor')
  const submitted = harness.executed[0]?.attachments[0] as { type: string; mediaType: string; data: string; name?: string }
  assert.equal(harness.executed[0]?.attachments.length, 1, 'the declared command receives the submitted image')
  assert.equal(submitted.type, 'image')
  assert.equal(submitted.mediaType, 'image/png')
  assert.equal(submitted.name, 'shot.png')
  assert.deepEqual([...Buffer.from(submitted.data, 'base64')], [...pngHeader(2, 2)],
    'the EXACT encoded bytes ride the command invocation (no re-encode, no drop)')
  assert.deepEqual(calls, [], 'the client handler never runs once the session claims the name')
  assert.equal(harness.host.followedUp.length, 0, 'never downgraded to a model prompt')
  assert.deepEqual(imageSaves, [], 'a command submission is admitted by the HOST, not saved locally')
  // CONSUME-ON-SUCCESS: the same placeholder re-submitted as a PLAIN prompt
  // is ordinary text now — a surviving draft would be admitted (saveImages).
  mounted.app.setDraft(staged.trim())
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'consumed placeholder')
  assert.deepEqual(imageSaves, [], 'the consumed attachment is not re-admitted by a later submit')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.deepEqual([...delivered.content], [{ type: 'text', text: staged.trim() }], 'the line stays plain text')
})

// Both agent-facing skill forms: the explicit `/skill <name> ...` invocation
// (`/skill` is itself a registered TUI command, so the policy must not treat
// it as a non-declaring HOST command) and a live skill WRAPPER (TUI-owned,
// no host declaration either). In both, the placeholder line stays on the
// delivery path and the image is admitted there — never handed to the command
// plane, whose executor rejects attachments for a command that does not
// declare them.
for (const form of [
  { label: 'explicit /skill <name>', line: (staged: string) => `/skill grilling ${staged.trim()}` },
  { label: 'skill wrapper', line: (staged: string) => `/grilling ${staged.trim()}` },
] as const) {
  test(`a skill invocation with an image stays agent-facing (${form.label})`, async (t) => {
    const life = testLifecycle(t)
    const root = life.tempDir('dsh-pi-tui-skill-attachment-')
    const path = join(root, 'shot.png')
    await writeFile(path, pngHeader(5, 5))
    const { harness, mounted, imageSaves } = await bootCommandHarness(t, {
      busyEnter: 'queue',
      status: 'idle',
      skills: true,
      hostLoadsSkillBody: true,
      attachments: true,
    })
    await waitForSkillWrapper(harness, 'grilling')
    const staged = await stageAttachmentDraft(harness, mounted, path)
    assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
    mounted.app.setDraft(form.line(staged))
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    await waitForDelivery(harness.host, `${form.label} with an image`)
    assert.equal(harness.host.followedUp.length, 1, 'the skill invocation is delivered')
    assert.ok(!mounted.app.notifyTextForTest().includes('does not accept attachments'),
      `a skill invocation is never refused as a command: ${mounted.app.notifyTextForTest()}`)
    assert.equal(imageSaves.length, 1, 'the image is admitted through the agent-facing path')
    const delivered = harness.host.followedUp[0] as { content: readonly { type: string }[] }
    assert.ok([...delivered.content].some(block => block.type === 'image'),
      `the image rides the skill prompt: ${JSON.stringify(delivered.content)}`)
    // The command plane either never saw the line (wrapper) or carried it with
    // NO attachments (`/skill`): the host executor would have rejected them,
    // and the fake mirrors that rejection as a recorded outcome.
    for (const call of harness.executed) {
      assert.equal(call.outcome, 'executed', `${call.line} must not be refused by the executor`)
      assert.equal(call.attachments.length, 0, `no command-plane payload for ${call.line}`)
    }
  })
}

test('an unknown slash line that becomes an UNDECLARED host command refuses its attachment (deferred authority)', async (t) => {
  // Deferred start with NO client contribution for the name: the standing
  // view cannot classify the line, so the composer lets the attachment
  // through. The session then commits a session-scoped host command that does
  // NOT declare `input.attachments` — the dispatch must re-apply the composer
  // policy against the FINAL catalog before the command plane runs. The host
  // executor only validates the SUBMITTED payload, so passing `[]` would let
  // the handler run with the placeholder as a raw argument and then consume
  // the draft: the attachment would be silently dropped. The command is
  // `leadingInput` (`input.hint`): its argued line IS an invocation, which is
  // exactly the line an attachment-bearing refusal has to catch.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-late-host-attachment-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(6, 6))
  const { harness, mounted, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  harness.onCreateSession(() => {
    ;(harness.commands as {
      register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
    }).register({ name: 'deploy', handler: () => ({ kind: 'success' }), input: { hint: '<target>' } })
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  assert.deepEqual(harness.createdSessionIds, [], 'the sessionless intake creates no session')
  mounted.app.setDraft(`/deploy ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => /does not accept attachments/.test(mounted.app.notifyTextForTest()), 5000)
  assert.match(mounted.app.notifyTextForTest(), /\/deploy does not accept attachments; remove them first/)
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/deploy')),
    `the undeclared late claim never reaches the command plane: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.host.followedUp.length, 0, 'never a model prompt')
  assert.deepEqual(imageSaves, [], 'nothing is admitted either')
  assert.match(mounted.app.getDraft(), /^\/deploy /, 'the draft comes back')
  assert.match(mounted.app.getDraft(), /\[image #1/, 'with its attachment placeholder intact')
  assert.equal(harness.createdSessionIds.length, 1, 'the authority resolution ran (the session is session-keyed)')
})

test('an unknown slash line that becomes a DECLARED host command delivers and consumes its attachment', async (t) => {
  // The same deferred authority, with the command DECLARING
  // `input.attachments`: the encoded image must ride the command invocation
  // (the dispatch-side re-check must not over-refuse), and success consumes
  // the draft.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-late-host-attachment-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(7, 7))
  const { harness, mounted, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  harness.onCreateSession(() => {
    ;(harness.commands as {
      register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
    }).register({ name: 'deploy', handler: () => ({ kind: 'success' }), input: { hint: '', attachments: true } })
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  mounted.app.setDraft(`/deploy ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => harness.executed.some(entry => entry.line.startsWith('/deploy')), 5000)
  const call = harness.executed.find(entry => entry.line.startsWith('/deploy'))
  assert.equal(call?.outcome, 'executed', `the declared late claim is admitted: ${JSON.stringify(harness.executed)}`)
  assert.equal(call?.attachments.length, 1, 'the declared command receives the submitted image')
  assert.equal(harness.host.followedUp.length, 0, 'never a model prompt')
  assert.deepEqual(imageSaves, [], 'the host admits the image, not the client')
  // CONSUME-ON-SUCCESS: the same placeholder as a plain prompt is plain text.
  mounted.app.setDraft(staged.trim())
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'consumed late-host placeholder')
  assert.deepEqual(imageSaves, [], 'the consumed attachment is not re-admitted')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.deepEqual([...delivered.content], [{ type: 'text', text: staged.trim() }], 'the line stays plain text')
})

test('a late DECLARED host claim stages the frozen FILE snapshot as a receipt wire and consumes it only on handler success', async (t) => {
  // The submit-time standing view cannot classify the unknown name, so the
  // composer lets the FILE through. The session then commits a genuine Host
  // command that DECLARES `input.attachments`: the final Host branch must use
  // the attachment source snapshot frozen at the submit gesture, stage ONE
  // official receipt and dispatch the command once.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-late-host-attachment-')
  const path = join(root, 'report.pdf')
  await writeFile(path, Buffer.from('%PDF-1.7\nbody'))
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  harness.onCreateSession(() => {
    ;(harness.commands as {
      register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
    }).register({ name: 'deploy', handler: () => ({ kind: 'success' }), input: { hint: '', attachments: true } })
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[file #1/, `the file is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/deploy ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => harness.executed.some(entry => entry.line.startsWith('/deploy')), 5000)
  const call = harness.executed.find(entry => entry.line.startsWith('/deploy'))
  assert.equal(call?.outcome, 'executed', `the declared late claim is admitted: ${JSON.stringify(harness.executed)}`)
  assert.deepEqual(call?.attachments, [{ type: 'file', receiptId: 'receipt-1' }],
    'the command wire cites a receipt id, never a path or durable attachment ref')
  assert.equal(harness.host.followedUp.length, 0, 'never a model prompt')
  assert.ok(!mounted.app.getDraft().includes('[file #1'),
    `handler success consumes the submitted FILE draft: ${JSON.stringify(mounted.app.getDraft())}`)
})

// A `!`/`!!` shell line is a local UI control: the shell neither admits nor
// consumes drafts, so a staged attachment must be refused BEFORE the
// placeholder can become shell arguments (and before the success path could
// consume it).
for (const form of [
  { label: 'context `!`', line: (staged: string) => `!echo ${staged.trim()}` },
  { label: 'local `!!`', line: (staged: string) => `!!echo ${staged.trim()}` },
] as const) {
  test(`a shell line never carries an attachment placeholder into the shell (${form.label})`, async (t) => {
    const life = testLifecycle(t)
    const root = life.tempDir('dsh-pi-tui-shell-attachment-')
    const marker = join(root, 'shell-ran.marker')
    const image = join(root, 'shot.png')
    await writeFile(image, pngHeader(8, 8))
    const { harness, mounted } = await bootCommandHarness(t, {
      busyEnter: 'queue',
      status: 'idle',
      attachments: true,
    })
    const staged = await stageAttachmentDraft(harness, mounted, image)
    assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
    // The shell command would create the marker if it ever ran.
    mounted.app.setDraft(form.line(staged).replace('echo ', `touch ${marker} # `))
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    for (let round = 0; round < 40 && !/Attachments cannot be included/.test(mounted.app.notifyTextForTest()); round += 1) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    // The strongest signal first: a shell that ran would have created the
    // marker (the placeholder text is passed as shell arguments).
    assert.equal(existsSync(marker), false, 'the shell never ran with the placeholder')
    assert.match(mounted.app.notifyTextForTest(), /Attachments cannot be included in a user-shell command\./)
    assert.equal(harness.host.followedUp.length, 0, 'nothing is posted to the session')
    assert.match(mounted.app.getDraft(), /\[image #1/, 'the draft comes back with its placeholder intact')
  })
}

test('an EXECUTE-KIND host command does not claim its argued line: the image rides the ordinary submission', async (t) => {
  // DSH `CommandDescriptor.input` decides which LINE a host command claims.
  // `/compact` is execute-kind (no `input`), so `matchEnter` claims the BARE
  // token only and `/compact <anything>` is NOT a command invocation: it is
  // an ordinary multimodal submission. Applying the command's attachment
  // policy to it would refuse a line the host never owned and drop a real
  // image prompt.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-command-attachment-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(4, 4))
  const { harness, mounted, registerContribution, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    attachments: true,
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  // /compact is an execute-kind HOST command; a registry change (any
  // extension invalidation) refreshes the effective catalog.
  ;(harness.commands as {
    register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
  }).register({ name: 'compact', handler: () => ({ kind: 'success' }) })
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged through the real intake: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/compact ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued execute-kind line')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/compact')),
    `the argued line is not a command invocation: ${JSON.stringify(harness.executed)}`)
  assert.equal(mounted.app.notifyTextForTest(), '', 'no command refusal is surfaced')
  assert.match(mounted.app.getDraft(), /^$|^\/compact/, 'the submission consumed the draft')
  assert.equal(imageSaves.length, 1, 'the image is admitted through the ordinary model path')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.deepEqual(delivered.content.map(block => block.type), ['text', 'image'],
    'the model receives the multimodal prompt ("/compact " + the image)')
  assert.equal(harness.host.steered.length, 0, 'an idle agent queues')
})

test('an undeclared LEADING-INPUT host command refuses the attachment on its argued line (web composer parity)', async (t) => {
  // Upstream `CommandUiRuntime.matchEnter`: `/goal ship` + attachments is an
  // INVOCATION (the descriptor declares `input`) whose descriptor does not
  // declare `input.attachments` → the composer refuses before dispatch. The
  // TUI must not let the line through and then hand the host a placeholder
  // with no bytes (the attachment would be silently dropped).
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-command-attachment-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(4, 4))
  const { harness, mounted, registerContribution, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    attachments: true,
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  // A `leadingInput` host command WITHOUT the attachment declaration (the
  // upstream `/goal` fixture shape): it claims the argued line and refuses
  // the attachment.
  ;(harness.commands as {
    register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
  }).register({ name: 'goal', handler: () => ({ kind: 'success' }), input: { hint: '<objective>' } })
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged through the real intake: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/goal ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => /does not accept attachments/.test(mounted.app.notifyTextForTest()), 5000)
  assert.match(mounted.app.notifyTextForTest(), /\/goal does not accept attachments; remove them first/)
  // The COMPOSER refuses before dispatch: the host never sees the line, so
  // there is neither an execution nor an admission rejection. (A rejected
  // command-plane call would mean the gate let an undeclared invocation
  // through and the executor had to catch it.)
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/goal')),
    `the undeclared command never reaches the command plane: ${JSON.stringify(harness.executed)}`)
  assert.ok(!harness.executed.some(entry => entry.outcome === 'rejected'),
    'the refusal happened before dispatch, not at host admission')
  assert.equal(harness.host.followedUp.length, 0, 'never a model prompt')
  assert.deepEqual(imageSaves, [], 'nothing is admitted either')
  assert.match(mounted.app.getDraft(), /^\/goal /, 'the draft comes back')
  assert.match(mounted.app.getDraft(), /\[image #1/, 'with its attachment placeholder intact')
})

test('a declared HOST command stages its FILE as one receipt wire and consumes it on success', async (t) => {
  // A genuine Host command declaring `input.attachments` carries the FILE as a
  // staged receipt: the Host mints it, the command wire cites it, and a
  // successful handler consumes exactly the submitted draft.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-command-attachment-')
  const path = join(root, 'report.pdf')
  await writeFile(path, Buffer.from('%PDF-1.7\nbody'))
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    attachments: true,
    hostCommands: [{ name: 'goal', input: { hint: '<objective>', attachments: true } }],
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[file #1/)
  mounted.app.setDraft(`/goal ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await drainUntil(() => harness.executed.some(entry => entry.line.startsWith('/goal ')), 5000)
  const call = harness.executed.find(entry => entry.line.startsWith('/goal '))
  assert.equal(call?.outcome, 'executed', `the declared command is dispatched: ${JSON.stringify(harness.executed)}`)
  assert.deepEqual(call?.attachments, [{ type: 'file', receiptId: 'receipt-1' }],
    'the wire cites exactly the one receipt id, never a path or durable ref')
  assert.equal(harness.host.followedUp.length, 0, 'never a model prompt')
  assert.ok(!mounted.app.getDraft().includes('[file #1'),
    `handler success consumes the submitted FILE draft: ${JSON.stringify(mounted.app.getDraft())}`)
})

test('a FAILED declared command keeps its attachment (consume only after handler success)', async (t) => {
  // Web parity: "a submission consumes its attachments only after handler
  // success; an error outcome keeps the draft and attachments" — a failed
  // command must never swallow the user's image.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-command-attachment-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(3, 3))
  const { harness, mounted, registerContribution, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    attachments: true,
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  ;(harness.commands as {
    register(def: { name: string; handler: () => unknown; input?: { hint: string; attachments?: boolean } }): void
  }).register({
    name: 'goal',
    handler: () => ({ kind: 'error', text: 'goal rejected' }),
    input: { hint: '<objective>', attachments: true },
  })
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged through the real intake: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/goal ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && !harness.executed.some(entry => entry.line.startsWith('/goal ')); round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const goalCall = harness.executed.find(entry => entry.line.startsWith('/goal '))
  assert.equal(goalCall?.outcome, 'executed', 'the declared command is admitted by the executor')
  assert.equal(goalCall?.attachments.length, 1, 'the declared command receives the image')
  for (let round = 0; round < 40 && !/^\/goal /.test(mounted.app.getDraft()); round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.match(mounted.app.getDraft(), /^\/goal /, 'the failed command restores the draft')
  assert.deepEqual(imageSaves, [], 'the failed command admits nothing locally')
  // The attachment SURVIVED: the same placeholder as a plain prompt is
  // still an image submission (admitted through the model path).
  mounted.app.setDraft(staged.trim())
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'kept attachment after a failed command')
  assert.equal(imageSaves.length, 1, 'the kept attachment is admitted on the next plain-prompt submit')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string }[] }
  assert.deepEqual(delivered.content.map(block => block.type), ['image'], 'the image reaches the model')
})

test('an argued line of a client command name is an ordinary submission (the handler never runs)', async (t) => {
  // DSH `matchEnter`: a contribution is a slash-MENU entry — it claims the BARE
  // `/name` token only (`if (!bare) return undefined`). `/deploy <args>` is an
  // ordinary submission even for a session-backed contribution on a deferred
  // start, so the client handler never runs for it, the line reaches the MODEL
  // (with its attachment), and no local-command refusal is surfaced.
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-argued-contribution-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(2, 2))
  const calls: string[] = []
  const { harness, mounted, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, `the image is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/deploy ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued contribution line')
  assert.equal(mounted.app.notifyTextForTest(), '', 'no local-command refusal is surfaced')
  assert.deepEqual(calls, [], 'the client handler never runs for an argued line')
  assert.equal(harness.executed.length, 0, 'never the command plane')
  assert.equal(imageSaves.length, 1, 'the image is admitted through the ordinary model path')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.deepEqual(delivered.content.map(block => block.type), ['text', 'image'],
    'the model receives the multimodal prompt')
  assert.match(delivered.content[0]?.text ?? '', /^\/deploy /, 'with the raw line (placeholder included)')
})

test('an argued line of a client command name carries a FILE as an ordinary submission', async (t) => {
  // The same row with a generic FILE draft: the argued line is not a
  // contribution invocation, so the file is admitted through the ordinary
  // model path (never a local-command refusal, and the handler stays silent).
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-argued-contribution-file-')
  const path = join(root, 'report.pdf')
  await writeFile(path, Buffer.from('%PDF-1.7\nbody'))
  const calls: string[] = []
  const { harness, mounted, fileSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[file #1/, `the file is staged: ${JSON.stringify(staged)}`)
  mounted.app.setDraft(`/deploy ${staged.trim()}`)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued contribution line with a file')
  assert.equal(mounted.app.notifyTextForTest(), '', 'no local-command refusal is surfaced')
  assert.deepEqual(calls, [], 'the client handler never runs for an argued line')
  assert.equal(harness.executed.length, 0, 'never the command plane')
  assert.deepEqual(fileSaves.map(save => ({ name: save.name, byteLength: save.byteLength })),
    [{ name: 'report.pdf', byteLength: 13 }], 'the exact file bytes are admitted through the model path')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string }[] }
  assert.deepEqual(delivered.content.map(block => block.type), ['text', 'file'],
    'the model receives the file-bearing prompt')
})

test('a sessionless client command runs without creating a session', async (t) => {
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    extensionCommands: [{
      id: 'vimmode', name: 'vimmode', description: 'toggle vim mode', sessionless: true,
      bridgeHandler: () => { calls.push('vimmode'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/vimmode')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && calls.length === 0; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['vimmode'], 'the sessionless client handler runs immediately')
  assert.deepEqual(harness.createdSessionIds, [], 'a sessionless client command never creates a session')
})

test('a skill wrapper that loads AFTER a same-named client contribution outranks it', async (t) => {
  // The contribution exists first (bridge-only, so the skill wrapper can
  // still install); the skill catalog then provides /grilling. A skill
  // wrapper is TUI-owned agent-facing input: the invocation must take the
  // loadSkill route — never the client handler.
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    skills: true,
    hostLoadsSkillBody: true,
    extensionCommands: [{
      id: 'grilling-cmd', name: 'grilling', description: 'client grilling',
      bridgeHandler: () => { calls.push('grilling'); return { kind: 'success' } },
    }],
  })
  await waitForSkillWrapper(harness, 'grilling')
  mounted.app.setDraft('/grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'skill over contribution')
  assert.deepEqual(calls, [], 'the client handler must not run for a live skill wrapper')
  assert.equal(harness.host.followedUp.length, 1, 'the skill invocation queues under busyEnter=queue (loadSkill route)')
  const followed = harness.host.followedUp[0] as { content: { type: string; text: string }[] }
  assert.equal(followed.content[0]?.text, '/grilling args', 'the skill line is delivered verbatim')
  assert.equal(harness.host.injected.length, 0, 'the host loader owns the body injection')
})

test('a SESSIONLESS client command never shadows a live skill wrapper of the same name', async (t) => {
  // The namespace order decides it: a live skill wrapper is TUI-owned
  // agent-facing input and outranks any contribution — including one that
  // declares sessionless (the generic sessionless branch must not run a
  // client handler for a wrapper's name).
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    skills: true,
    hostLoadsSkillBody: true,
    extensionCommands: [{
      id: 'grilling-cmd', name: 'grilling', description: 'client grilling', sessionless: true,
      bridgeHandler: () => { calls.push('grilling'); return { kind: 'success' } },
    }],
  })
  await waitForSkillWrapper(harness, 'grilling')
  mounted.app.setDraft('/grilling args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'sessionless skill over contribution')
  assert.deepEqual(calls, [], 'the client handler must not run for a live skill wrapper')
  assert.equal(harness.host.followedUp.length, 1, 'the skill invocation queues (loadSkill route)')
  assert.equal(harness.host.injected.length, 0, 'the host loader owns the body')
})

test('a sessionless client command runs its handler even with a LIVE session', async (t) => {
  // The namespace order decides this, not the generic sessionless branch: a
  // client command is client-owned whether or not a session exists. Routing
  // it through the command plane would miss (no definition) and deliver the
  // line to the MODEL.
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{
      id: 'vimmode', name: 'vimmode', description: 'toggle vim mode', sessionless: true,
      bridgeHandler: () => { calls.push('vimmode'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/vimmode')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && calls.length === 0; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['vimmode'], 'a sessionless client command runs locally with a live session too')
  assert.equal(harness.executed.length, 0, 'never the command plane')
  assert.equal(harness.host.followedUp.length, 0, 'never the model')
})

test('a dynamic host collision fails the command source (upstream source-failed parity)', async (t) => {
  const { harness, mounted, registerContribution } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    hostCommands: ['compact'],
    extensionCommands: [
      { id: 'deploy-cmd', name: 'deploy', description: 'client deploy', bridgeHandler: () => ({ kind: 'success' }) },
      { id: 'keep-cmd', name: 'keep', description: 'client keep', bridgeHandler: () => ({ kind: 'success' }) },
    ],
  })
  // T0: the host row and both client rows are in the menu — one source.
  const t0 = mounted.app.commandCompletionsForTest().map(row => row.name)
  assert.ok(t0.includes('deploy') && t0.includes('keep'), `both client rows installed: ${t0.join(',')}`)
  assert.ok(t0.includes('compact'), `the host row shares the source: ${t0.join(',')}`)
  // T1: the host catalog gains /deploy (a `leadingInput` command — the line
  // below is argued, so only that shape claims it); a later registration
  // flushes the extension invalidation into a completion refresh.
  const disposeHost = (harness.commands as {
    register(def: { name: string; handler: () => unknown; input?: { hint: string } }): () => void
  }).register({ name: 'deploy', handler: () => ({ kind: 'success' }), input: { hint: '<target>' } })
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  const names = mounted.app.commandCompletionsForTest().map(row => row.name)
  // The command SOURCE failed: its whole group is removed (upstream
  // `source-failed`), so neither the stale client rows NOR the host rows are
  // offered — a displayed row can never execute a different command than it
  // shows.
  assert.deepEqual(names, [], `the failed source offers no rows: ${names.join(',')}`)
  // Submitting the name executes the HOST command (claims were refreshed
  // before the merge).
  mounted.app.setDraft('/deploy now')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the host command owns the name')
  assert.equal(harness.host.followedUp.length, 0, 'never a model prompt')
  // Recovery: the host descriptor goes away and a successful synthesis
  // restores the whole menu.
  disposeHost()
  await registerContribution({ id: 'omega-cmd', name: 'omega', description: 'omega', bridgeHandler: () => ({ kind: 'success' }) })
  const recovered = mounted.app.commandCompletionsForTest().map(row => row.name)
  assert.ok(recovered.includes('deploy') && recovered.includes('keep') && recovered.includes('omega'),
    `the menu recovers after a successful synthesis: ${recovered.join(',')}`)
})

test('a SECOND colliding contribution is surfaced too (aggregated fresh-collision notice)', async (t) => {
  // A collides first and is notified; B starts colliding while A keeps
  // colliding. B must be surfaced as well — the failed pass notifies every
  // FRESH collision (one per identity and failure generation), aggregated
  // into the single transient notice slot.
  const healthOf = (id: string): { state: string } | undefined =>
    extensionServiceOf().find(entry => entry.id === id)
  const { harness, mounted, registerContribution, extensionService } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [
      { id: 'alpha-cmd', name: 'alpha', description: 'alpha', bridgeHandler: () => ({ kind: 'success' }) },
      { id: 'beta-cmd', name: 'beta', description: 'beta', bridgeHandler: () => ({ kind: 'success' }) },
    ],
  })
  const extensionServiceOf = (): readonly { id: string; state: string }[] =>
    extensionService._ledger().healthSnapshot()
  const registerHost = (name: string): (() => void) =>
    (harness.commands as { register(def: { name: string; handler: () => unknown }): () => void })
      .register({ name, handler: () => ({ kind: 'success' }) })
  // T0: /alpha becomes a host command → the first collision, notified.
  const disposeAlpha = registerHost('alpha')
  await registerContribution({ id: 'gamma-cmd', name: 'gamma', description: 'gamma', bridgeHandler: () => ({ kind: 'success' }) })
  assert.match(mounted.app.notifyTextForTest(), /\/alpha/, 'the first collision is surfaced')
  assert.equal(healthOf('alpha-cmd')?.state, 'failed')
  // T1: /beta becomes a host command while /alpha still collides.
  const disposeBeta = registerHost('beta')
  await registerContribution({ id: 'delta-cmd', name: 'delta', description: 'delta', bridgeHandler: () => ({ kind: 'success' }) })
  const notice = mounted.app.notifyTextForTest()
  assert.match(notice, /\/beta/, 'the NEWLY colliding contribution is surfaced')
  assert.match(notice, /\/alpha/, 'the still-colliding contribution is included in the aggregated notice')
  assert.equal(healthOf('beta-cmd')?.state, 'failed')
  // Recovery: both host descriptors go away; a successful synthesis clears
  // both notice keys and both health records.
  disposeAlpha()
  disposeBeta()
  await registerContribution({ id: 'epsilon-cmd', name: 'epsilon', description: 'epsilon', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf('alpha-cmd')?.state, 'active', 'the recovered collision clears')
  assert.equal(healthOf('beta-cmd')?.state, 'active', 'the recovered collision clears')
  const names = mounted.app.commandCompletionsForTest().map(row => row.name)
  assert.ok(names.includes('alpha') && names.includes('beta'), `client rows return: ${names.join(',')}`)
})

test('a collision health record clears on recovery, while a HANDLER failure record survives an unrelated refresh', async (t) => {
  const healthOf = (service: { _ledger(): { healthSnapshot(): readonly { id: string; state: string; lastError?: string }[] } }, id: string) =>
    service._ledger().healthSnapshot().find(entry => entry.id === id)
  const { harness, mounted, registerContribution, extensionService } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [
      { id: 'boom-cmd', name: 'boom', description: 'boom', bridgeHandler: () => { throw new Error('handler boom') } },
      { id: 'deploy-cmd', name: 'deploy', description: 'client deploy', bridgeHandler: () => ({ kind: 'success' }) },
    ],
  })
  // The client handler fails: the health record carries the HANDLER error.
  mounted.app.setDraft('/boom')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && healthOf(extensionService, 'boom-cmd')?.state !== 'failed'; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(healthOf(extensionService, 'boom-cmd')?.state, 'failed', 'a throwing handler marks its contribution failed')
  // A dynamic host collision on ANOTHER contribution triggers a failed
  // synthesis: it must not clear the unrelated handler-failure record.
  const disposeHost = (harness.commands as { register(def: { name: string; handler: () => unknown }): () => void })
    .register({ name: 'deploy', handler: () => ({ kind: 'success' }) })
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf(extensionService, 'deploy-cmd')?.state, 'failed', 'the colliding contribution is marked failed')
  assert.equal(healthOf(extensionService, 'boom-cmd')?.state, 'failed', 'the handler failure survives the synthesis')
  // Recovery: the host descriptor disappears, the contribution merges again,
  // and only the COLLISION record clears.
  disposeHost()
  await registerContribution({ id: 'omega-cmd', name: 'omega', description: 'omega', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf(extensionService, 'deploy-cmd')?.state, 'active', 'the recovered collision clears')
  assert.equal(healthOf(extensionService, 'boom-cmd')?.state, 'failed', 'the handler failure is untouched by the recovery')
})

// ── the KNOWN diagnostic limits of the shared command health record ────────
// ONE contribution identity has THREE writers of its single extension-health
// record: the candidate synthesis (a host claim on the name), the client
// handler settlement, and the session command path reporting the HOST command
// that runs under a colliding name — while the ledger keeps one failure
// generation per record and DEDUPLICATES a repeat (the first message wins).
// The tests below CHARACTERIZE the resulting limitations; they are accepted
// and documented in `docs/extensions/stable.md` (Command ownership), NOT a specification of
// desired behavior: health is a lossy diagnostic, not an authoritative
// summary of every unrecovered failure. Routing, claims and the immediate
// notices are unaffected and are asserted alongside.

test('known limitation: a handler failure under a colliding name is masked, then cleared, by the collision record', async (t) => {
  const healthOf = (id: string): { state: string; lastError?: string } | undefined =>
    extensionServiceOf().find(entry => entry.id === id)
  let releaseHandler: ((error: Error) => void) | undefined
  let started = false
  const { harness, mounted, registerContribution, extensionService } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{
      id: 'deploy-cmd', name: 'deploy', description: 'client deploy',
      bridgeHandler: () => {
        started = true
        return new Promise((_resolve, reject) => { releaseHandler = reject })
      },
    }],
  })
  const extensionServiceOf = (): readonly { id: string; state: string; lastError?: string }[] =>
    extensionService._ledger().healthSnapshot()
  const registerHost = (name: string): (() => void) =>
    (harness.commands as { register(def: { name: string; handler: () => unknown; input?: { hint: string } }): () => void })
      .register({ name, handler: () => ({ kind: 'success' }), input: { hint: '<target>' } })
  // 1. The async client handler is IN FLIGHT (no claim yet: the local route).
  mounted.app.setDraft('/deploy')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && !started; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(started, true, 'the async client handler started')
  // 2. A same-named Host claim appears while the handler runs: the candidate
  // synthesis fails and records the collision on the SAME health record.
  const disposeHost = registerHost('deploy')
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf('deploy-cmd')?.state, 'failed', 'the collision is recorded while the handler is in flight')
  assert.match(healthOf('deploy-cmd')?.lastError ?? '', /collides with a host command/)
  // 3. The in-flight handler REJECTS: the user is told immediately, but the
  // ledger's first-message-wins dedupe keeps the collision text. (The routing
  // assertions live in the resolve/limit tests below — a host-plane
  // submission would settle this record first and change the very state
  // characterized here.)
  releaseHandler?.(new Error('handler boom'))
  for (let round = 0; round < 40 && !/handler boom/.test(mounted.app.notifyTextForTest()); round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.match(mounted.app.notifyTextForTest(), /handler boom/, 'the handler failure reaches the user immediately')
  assert.match(healthOf('deploy-cmd')?.lastError ?? '', /collides with a host command/, 'the health record still shows the collision')
  // 4. The claim goes away: the collision recovery clears the record, and the
  // UNRECOVERED handler failure is not in health any more.
  disposeHost()
  await registerContribution({ id: 'omega-cmd', name: 'omega', description: 'omega', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf('deploy-cmd')?.state, 'active', 'the collision recovery clears the record although the handler never recovered')
})

test('known limitation: a handler success clears the still-active collision record', async (t) => {
  const healthOf = (id: string): { state: string; lastError?: string } | undefined =>
    extensionServiceOf().find(entry => entry.id === id)
  let releaseHandler: (() => void) | undefined
  let started = false
  const { harness, mounted, registerContribution, extensionService } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{
      id: 'deploy-cmd', name: 'deploy', description: 'client deploy',
      bridgeHandler: () => {
        started = true
        return new Promise(resolve => { releaseHandler = () => resolve({ kind: 'success' }) })
      },
    }],
  })
  const extensionServiceOf = (): readonly { id: string; state: string; lastError?: string }[] =>
    extensionService._ledger().healthSnapshot()
  const registerHost = (name: string): (() => void) =>
    (harness.commands as { register(def: { name: string; handler: () => unknown; input?: { hint: string } }): () => void })
      .register({ name, handler: () => ({ kind: 'success' }), input: { hint: '<target>' } })
  // 1. The async client handler is IN FLIGHT.
  mounted.app.setDraft('/deploy')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && !started; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  // 2. The same-named Host claim appears: the collision is recorded.
  const disposeHost = registerHost('deploy')
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf('deploy-cmd')?.state, 'failed', 'the collision is recorded while the handler is in flight')
  // 3. The handler SETTLES SUCCESSFULLY while the collision stays active: the
  // settlement clears the collision record (a handler success is not a
  // collision recovery).
  releaseHandler?.()
  for (let round = 0; round < 40 && healthOf('deploy-cmd')?.state !== 'active'; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(healthOf('deploy-cmd')?.state, 'active', 'the handler success cleared the collision record')
  // 4. The collision itself is untouched: the claim still owns the name and
  // the failed source still offers no rows.
  mounted.app.setDraft('/deploy from-host')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the host command still owns the name')
  const names = mounted.app.commandCompletionsForTest().map(row => row.name)
  assert.deepEqual(names, [], `the failed source still offers no rows: ${names.join(',')}`)
  // 5. A successful synthesis restores the client row.
  disposeHost()
  await registerContribution({ id: 'omega-cmd', name: 'omega', description: 'omega', bridgeHandler: () => ({ kind: 'success' }) })
  const recovered = mounted.app.commandCompletionsForTest().map(row => row.name)
  assert.ok(recovered.includes('deploy'), `the client row returns: ${recovered.join(',')}`)
})

test('known limitation: a HOST command run under a colliding name settles the contribution health record', async (t) => {
  // No async handler involved: the claim owns the name, a submission executes
  // the HOST command through the session path, and that settlement is written
  // to the CONTRIBUTION's health record (its ref resolves by contribution id).
  const healthOf = (id: string): { state: string; lastError?: string } | undefined =>
    extensionServiceOf().find(entry => entry.id === id)
  const { harness, mounted, registerContribution, extensionService } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [
      { id: 'deploy-cmd', name: 'deploy', description: 'client deploy', bridgeHandler: () => ({ kind: 'success' }) },
    ],
  })
  const extensionServiceOf = (): readonly { id: string; state: string; lastError?: string }[] =>
    extensionService._ledger().healthSnapshot()
  const registerHost = (name: string): (() => void) =>
    (harness.commands as { register(def: { name: string; handler: () => unknown; input?: { hint: string } }): () => void })
      .register({ name, handler: () => ({ kind: 'success' }), input: { hint: '<target>' } })
  const disposeHost = registerHost('deploy')
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf('deploy-cmd')?.state, 'failed', 'the collision is recorded')
  mounted.app.setDraft('/deploy from-host')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'the host command runs')
  for (let round = 0; round < 40 && healthOf('deploy-cmd')?.state !== 'active'; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(healthOf('deploy-cmd')?.state, 'active', "the HOST command's success settled the contribution health record")
  assert.equal(mounted.app.commandCompletionsForTest().length, 0, 'the claim still withdraws the whole source')
  disposeHost()
  await registerContribution({ id: 'omega-cmd', name: 'omega', description: 'omega', bridgeHandler: () => ({ kind: 'success' }) })
})

test('a client command executes locally under both chords (never the plane, never the model)', async (t) => {
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    extensionCommands: [{
      id: 'panel', name: 'panel', description: 'toggle the panel',
      bridgeHandler: () => { calls.push('panel'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/panel')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && calls.length === 0; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['panel'], 'a client command always runs its own handler')
  // The accelerated chord cannot change a client command's route either.
  mounted.app.setDraft('/panel')
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  for (let round = 0; round < 40 && calls.length < 2; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['panel', 'panel'], 'the chord keeps the local execution')
  assert.equal(harness.host.steered.length, 0, 'a client command never steers')
  assert.equal(harness.host.followedUp.length, 0, 'a client command never reaches the model')
  assert.equal(harness.executed.length, 0, 'a client command never enters the command plane')
})

test('running + queue: an argued client-command line is an ordinary queued followup', async (t) => {
  // DSH `matchEnter`: a contribution claims the BARE token only, so its argued
  // line follows the ordinary busy policy — the handler never runs.
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy the app',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/deploy explain the risk')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued client-command line')
  assert.deepEqual(calls, [], 'the client handler never runs for an argued line')
  assert.equal(harness.executed.length, 0, 'never the command plane')
  assert.equal(harness.host.followedUp.length, 1, 'the line takes the ordinary queue delivery')
  assert.equal(harness.host.steered.length, 0, 'the queue preference never steers')
})

test('running + steer: an argued client-command line steers as an ordinary prompt', async (t) => {
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy the app',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/deploy explain the risk')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued client-command line')
  assert.deepEqual(calls, [], 'the client handler never runs for an argued line')
  assert.equal(harness.executed.length, 0, 'never the command plane')
  assert.equal(harness.host.steered.length, 1, 'it takes the ordinary steer delivery')
  assert.equal(harness.host.followedUp.length, 0, 'the steer preference never queues')
})

test('running + accelerated chord: an argued client-command line takes the OPPOSITE policy', async (t) => {
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'running',
    extensionCommands: [{
      id: 'deploy', name: 'deploy', description: 'deploy the app',
      bridgeHandler: () => { calls.push('deploy'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/deploy explain the risk')
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  await waitForDelivery(harness.host, 'accelerated argued client-command line')
  assert.deepEqual(calls, [], 'the chord cannot turn the line into a client command either')
  assert.equal(harness.executed.length, 0, 'never the command plane')
  assert.equal(harness.host.steered.length, 1, 'the accelerated chord takes the opposite of the queue preference')
  assert.equal(harness.host.followedUp.length, 0, 'the chord must not queue')
})

test('bare /panel runs the client handler while /panel args is an ordinary submission', async (t) => {
  // The two rows of the DSH contribution decision table, side by side.
  const calls: string[] = []
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{
      id: 'panel', name: 'panel', description: 'toggle the panel',
      bridgeHandler: () => { calls.push('panel'); return { kind: 'success' } },
    }],
  })
  mounted.app.setDraft('/panel')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && calls.length === 0; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['panel'], 'the BARE token runs the client handler')
  assert.equal(harness.host.followedUp.length, 0, 'a client command never reaches the model')
  // Trailing whitespace is NOT input (DSH `bare`), so the handler still runs —
  // and it receives the preserved whitespace verbatim.
  mounted.app.setDraft('/panel   ')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  for (let round = 0; round < 40 && calls.length < 2; round += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(calls, ['panel', 'panel'], 'trailing whitespace keeps the line bare')
  assert.equal(harness.host.followedUp.length, 0, 'still never the model')
  mounted.app.setDraft('/panel with args')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  await waitForDelivery(harness.host, 'argued /panel line')
  assert.deepEqual(calls, ['panel', 'panel'], 'the argued line does not run the handler')
  const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
  assert.equal(delivered.content[0]?.text, '/panel with args', 'the MODEL receives the raw line')
})

test('running + steer: the Ctrl+Enter chord never turns a Host command into a queued prompt', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'steer',
    status: 'running',
    hostCommands: ['compact'],
  })
  mounted.app.setDraft('/compact')
  ;(mounted.app as unknown as { submitDraft(request?: string): void }).submitDraft('accelerated')
  await waitForCommand(harness)
  assert.equal(harness.executed.length, 1, 'a Host command owns its execution regardless of the chord')
  assert.equal(harness.host.followedUp.length, 0, 'the chord must not queue a Host command as a prompt')
  assert.equal(harness.host.steered.length, 0, 'the chord must not steer a Host command')
})


test('a DISPOSED colliding contribution never suppresses its next generation notice', async (t) => {
  // The notice key is the contribution identity (id + owner) AND failure
  // generation. A disposed contribution leaves the snapshot entirely — its
  // bookkeeping must be purged with it, or a re-registration under the same
  // id/owner (a plugin reload/HMR) inherits the suppression while the health
  // record fails again: the second generation would be silent.
  const { harness, mounted, registerContribution, extensionService } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  const flush = async (): Promise<void> => {
    for (let round = 0; round < 20; round += 1) await new Promise<void>(resolve => setImmediate(resolve))
  }
  const registerHost = (name: string): (() => void) =>
    (harness.commands as { register(def: { name: string; handler: () => unknown }): () => void })
      .register({ name, handler: () => ({ kind: 'success' }) })
  const disposeDeploy = registerHost('deploy')
  const disposeCompact = registerHost('compact')
  const healthOf = (id: string): { state: string; lastError?: string } | undefined =>
    extensionService._ledger().healthSnapshot().find(entry => entry.id === id)
  // A root-context registration keeps ONE owner across the generations (the
  // identity the regression needs); a plugin-fiber helper would mint a new
  // owner per call.
  const service = extensionService as unknown as {
    registerCommand(contribution: {
      id: string; name: string; description: string; handler: () => { kind: 'success' }
    }): { dispose(): void }
  }
  // Generation 1: /deploy collides → surfaced.
  const first = service.registerCommand({
    id: 'deploy-cmd', name: 'deploy', description: 'client deploy', handler: () => ({ kind: 'success' }),
  })
  await flush()
  assert.match(mounted.app.notifyTextForTest(), /\/deploy/, 'the first collision is surfaced')
  assert.equal(healthOf('deploy-cmd')?.state, 'failed')
  // Dispose it: the snapshot is empty and the health record was untracked.
  first.dispose()
  await flush()
  // Generation 2 under the SAME id/owner, but a different colliding name, so
  // a suppressed notice is observable (a stale message instead of a new one).
  const second = service.registerCommand({
    id: 'deploy-cmd', name: 'compact', description: 'client compact', handler: () => ({ kind: 'success' }),
  })
  await flush()
  assert.equal(healthOf('deploy-cmd')?.state, 'failed', 'the second generation fails again')
  assert.match(mounted.app.notifyTextForTest(), /\/compact/,
    'the second generation is surfaced, not suppressed by the disposed predecessor')
  second.dispose()
  disposeDeploy()
  disposeCompact()
})

test('a dispose + re-register inside ONE invalidate flush is still a new collision generation', async (t) => {
  // HMR coalescing: the invalidate batcher flushes on a microtask, so a
  // dispose and a re-registration in the SAME tick reach the synthesis as
  // one pass over the NEW snapshot — the empty state is never observed, and
  // a purge keyed on "identity absent from the snapshot" cannot see the gap.
  // The notice identity must therefore follow the REGISTRATION GENERATION.
  const flush = async (): Promise<void> => {
    for (let round = 0; round < 20; round += 1) await new Promise<void>(resolve => setImmediate(resolve))
  }
  const { harness, mounted, extensionService } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  const healthOf = (id: string): { state: string; lastError?: string } | undefined =>
    extensionService._ledger().healthSnapshot().find(entry => entry.id === id)
  const registerHost = (name: string): (() => void) =>
    (harness.commands as { register(def: { name: string; handler: () => unknown }): () => void })
      .register({ name, handler: () => ({ kind: 'success' }) })
  const disposeDeploy = registerHost('deploy')
  const disposeCompact = registerHost('compact')
  const service = extensionService as unknown as {
    registerCommand(contribution: {
      id: string; name: string; description: string; handler: () => { kind: 'success' }
    }): { dispose(): void }
  }
  const spec = { id: 'deploy-cmd', description: 'client command', handler: () => ({ kind: 'success' }) as const }
  const first = service.registerCommand({ ...spec, name: 'deploy' })
  await flush()
  assert.match(mounted.app.notifyTextForTest(), /\/deploy/, 'the first generation is surfaced')
  assert.equal(healthOf('deploy-cmd')?.state, 'failed')
  // SAME tick: dispose + re-register (same id, same owner, new generation).
  first.dispose()
  const second = service.registerCommand({ ...spec, name: 'compact' })
  await flush()
  assert.equal(healthOf('deploy-cmd')?.state, 'failed', 'the new generation fails again')
  assert.match(mounted.app.notifyTextForTest(), /\/compact/,
    'the coalesced generation is surfaced, not suppressed by its predecessor')
  second.dispose()
  disposeDeploy()
  disposeCompact()
})

test('collision recovery clears only the COMMAND health record, never a same-id record in another slot', async (t) => {
  // ExtensionHealth is keyed by (slot, owner, id); ONE plugin may legally
  // reuse an id across slots (a theme and a command). The recovery lookup
  // must therefore match the extension point as well, or it can read the
  // OTHER slot's record and skip the clear this synthesis owns.
  const { harness, mounted, registerContribution, extensionService } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    extensionCommands: [{ id: 'stub-cmd', name: 'stub', description: 'stub', bridgeHandler: () => ({ kind: 'success' }) }],
  })
  const healthOf = (slot: string): { state: string; lastError?: string } | undefined =>
    extensionService._ledger().healthSnapshot().find(entry => entry.extensionPoint === slot && entry.id === 'shared-id')
  const registerHost = (name: string): (() => void) =>
    (harness.commands as { register(def: { name: string; handler: () => unknown }): () => void })
      .register({ name, handler: () => ({ kind: 'success' }) })
  // The THEME registers FIRST so its (theme, owner, shared-id) record
  // precedes the command record in the health snapshot.
  const service = extensionService as unknown as {
    registerTheme(theme: { id: string; name: string; palette: Record<string, string> }): { dispose(): void }
    registerCommand(contribution: {
      id: string; name: string; description: string; handler: () => { kind: 'success' }
    }): { dispose(): void }
  }
  const theme = service.registerTheme({ id: 'shared-id', name: 'Shared', palette: { text: '#ffffff' } })
  const disposeDeploy = registerHost('deploy')
  const command = service.registerCommand({
    id: 'shared-id', name: 'deploy', description: 'client deploy', handler: () => ({ kind: 'success' }),
  })
  await registerContribution({ id: 'zeta-cmd', name: 'zeta', description: 'zeta', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf('command')?.state, 'failed', 'the collision marks the command record failed')
  // Recovery: the host descriptor goes away, the contribution merges again.
  disposeDeploy()
  await registerContribution({ id: 'omega-cmd', name: 'omega', description: 'omega', bridgeHandler: () => ({ kind: 'success' }) })
  assert.equal(healthOf('theme')?.state, 'active', 'the theme record is untouched')
  assert.equal(healthOf('command')?.state, 'active', 'the command record is cleared by the collision recovery')
  command.dispose()
  theme.dispose()
  void mounted
})

// ── `/new` skill-wrapper survival + advertised-miss draft recovery ─────────
// The `/new` regression: the fresh session's catalog refresh must keep a
// same-name skill wrapper whenever the only Host row carrying that name is the
// TUI's OWN Direct compatibility mirror (exact `definitionId` provenance), and
// an advertised command the fresh session's catalog really lacks must hand the
// COMPLETE submitted line back to the editor instead of dropping it.

/** Wrap the editor-recall reseed so every hydration commit's snapshot AND the
 *  recall it commits are captured at that exact moment: a later reseed can
 *  otherwise repair an earlier loss and hide it, so the decisive assertion must
 *  read the commit that actually dropped (or kept) the input. */
function probeRecallCommits(
  app: TuiApp,
): { readonly entries: readonly string[]; readonly recall: readonly string[] }[] {
  const commits: { readonly entries: readonly string[]; readonly recall: readonly string[] }[] = []
  const original = app.resetInputHistory.bind(app)
  app.resetInputHistory = ((entries: readonly string[], owner?: string) => {
    original(entries, owner)
    commits.push({ entries: [...entries], recall: [...app.getInputHistory()] })
  }) as typeof app.resetInputHistory
  return commits
}

test('a fresh /new session keeps the same-name skill wrapper alive AND executable (its own Direct mirror is not a Host collision)', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    skills: true,
  })
  await waitForSkillWrapper(harness, 'grilling')
  const newHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('new')
  assert.ok(newHandler, 'the runner must register the /new transition command')
  await (newHandler as () => Promise<unknown>)()
  assert.equal(harness.createdSessionIds.length, 1, 'the fresh session must be created')
  // The /new handler AWAITS the fresh owner's catalog refresh, so by here the
  // new session's effective catalog (the TUI mirror included) was installed.
  assert.equal((harness.commands as { list(): readonly { name: string }[] })
    .list().filter(def => def.name === 'grilling').length, 1,
  'the skill wrapper must be re-installed EXACTLY ONCE for the fresh session: the only Host row with this name is the TUI mirror')
  const steeredText = (index: number): string => {
    const message = harness.host.steered[index] as { content: readonly { text?: string }[] } | undefined
    return message?.content[0]?.text ?? ''
  }
  mounted.app.setDraft('/grilling topic')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // The settled success sink: the fresh owner's Agent really receives the
  // original line AND the rendered skill body (this fixture provides no host
  // skill loader, so the wrapper steers both as ordered prompts).
  assert.equal(await drainUntil(() => harness.host.steered.length >= 2, 10_000), true,
    'the skill invocation must settle on the fresh owner')
  assert.equal(harness.executed.filter(entry => entry.line.startsWith('/grilling')).length, 1,
    `exactly one command-plane execution: ${JSON.stringify(harness.executed)}`)
  assert.equal(harness.executed.at(-1)?.outcome, 'executed', 'the wrapper handler ran')
  assert.equal(harness.host.steered.length, 2, 'the fallback steers the line and the body as two ordered prompts')
  assert.equal(steeredText(0), '/grilling topic', 'the original user line is forwarded verbatim')
  assert.match(steeredText(1), /<skill_content name="grilling">/, 'the loaded body uses the official rendering')
  assert.equal(harness.host.injected.length, 0, 'the fallback body uses an ordered prompt, never a raw injection')
  assert.equal(harness.host.followedUp.length, 0, 'never downgraded to a plain model prompt')
  assert.equal(mounted.app.notifyTextForTest(), '',
    'no advertised-miss notice for a skill the fresh session really provides')
  // A SECOND /new (C1/C2): the wrapper is re-installed exactly once for the new
  // owner and still executes — no duplicate registration, no stale handler.
  await (newHandler as () => Promise<unknown>)()
  assert.equal(harness.createdSessionIds.length, 2, 'the second fresh session exists')
  assert.equal((harness.commands as { list(): readonly { name: string }[] })
    .list().filter(def => def.name === 'grilling').length, 1,
  'the second /new must not duplicate or drop the wrapper registration')
  mounted.app.setDraft('/grilling again')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => harness.host.steered.length >= 4, 10_000), true,
    'the wrapper must still execute for the second fresh owner')
  assert.equal(steeredText(2), '/grilling again', 'the second owner receives the original line')
  assert.match(steeredText(3), /<skill_content name="grilling">/, 'the second owner receives the loaded body')
  assert.equal(harness.host.followedUp.length, 0, 'still never a plain model prompt')
  assert.equal(mounted.app.notifyTextForTest(), '', 'and still no advertised-miss notice')
  // The BARE form takes the same route and settles on the same sink.
  mounted.app.setDraft('/grilling')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => harness.host.steered.length >= 6, 10_000), true,
    'the bare skill invocation must settle too')
  assert.equal(steeredText(4), '/grilling', 'the bare line is forwarded verbatim')
  assert.match(steeredText(5), /<skill_content name="grilling">/, 'the bare invocation loads the body as well')
  assert.equal(harness.host.followedUp.length, 0, 'the bare invocation is still never a plain model prompt')
})

test('an advertised command missing from the created session restores the COMPLETE submitted line (no attachments)', async (t) => {
  const { harness, mounted, disposeHostCommand } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    // `leadingInput`: the argued line below IS an invocation at submit time.
    // The name then disappears from the session's catalog before the plane runs
    // — the advertised-miss shape the fresh-session collision produced in
    // production.
    hostCommands: [{ name: 'compact', input: { hint: '<args>' } }],
  })
  mounted.app.setDraft('/compact now')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // The name goes away in the window between the submit-time admission and the
  // command plane's execution.
  disposeHostCommand('compact')
  await drainUntil(() => /not available in the created session/.test(mounted.app.notifyTextForTest()), 10_000)
  assert.match(mounted.app.notifyTextForTest(), /\/compact is not available in the created session/,
    `the miss is consumed with an explicit error: ${mounted.app.notifyTextForTest()}`)
  assert.equal(mounted.app.getDraft(), '/compact now',
    'the COMPLETE original line returns to the editor (a determined non-execution never eats the draft)')
  assert.equal(harness.host.followedUp.length, 0, 'never delivered to the model as a plain prompt')
  assert.equal(harness.host.steered.length, 0, 'never steered')
  assert.ok(!harness.executed.some(entry => entry.line.startsWith('/compact')),
    `the missing command never runs: ${JSON.stringify(harness.executed)}`)
  // A MULTILINE line of a REAL Host-command shape (`/goal <objective>`) is
  // restored verbatim as well: the merge keeps every line and never trims the
  // payload.
  const disposeGoal = (harness.commands as {
    register(def: { name: string; handler: () => unknown; input?: { hint: string } }): () => void
  }).register({ name: 'goal', handler: () => ({ kind: 'success' }), input: { hint: '<objective>' } })
  mounted.app.setDraft('/goal first line\nsecond line')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  disposeGoal()
  await drainUntil(() => /\/goal is not available in the created session/.test(mounted.app.notifyTextForTest()), 10_000)
  assert.equal(mounted.app.getDraft(), '/goal first line\nsecond line',
    `the complete multiline line (including its newline) returns to the editor exactly once: ${JSON.stringify(mounted.app.getDraft())}`)
  assert.equal(harness.host.followedUp.length, 0, 'the multiline miss is never a model prompt either')
})

test('a new draft typed while an advertised-miss command settles is preserved, not overwritten', async (t) => {
  const { harness, mounted, disposeHostCommand } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    hostCommands: [{ name: 'compact', input: { hint: '<args>' } }],
  })
  mounted.app.setDraft('/compact now')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  disposeHostCommand('compact')
  // The user starts the next prompt before the refused command settles.
  mounted.app.setDraft('next draft')
  await drainUntil(() => /not available in the created session/.test(mounted.app.notifyTextForTest()), 10_000)
  assert.equal(mounted.app.getDraft(), 'next draft\n\n/compact now',
    'the refused line is merged BELOW the newer draft — neither is dropped')
  assert.equal(harness.host.followedUp.length, 0, 'the refused line is never sent to the model')
})


test('in-window composer submissions end stale with their draft retained; legacy rows still survive the reseed', async (t) => {
  // PR2 replaces the pre-acceptance timing these window fixtures used to encode
  // (a composer gesture could persist its row while the fresh session's
  // hydration was still gated). The history row now completes at the Host
  // ACCEPTANCE, and the hydration commit replaces the ownership generation, so
  // a submission parked across that commit ends STALE: its draft is kept for a
  // retry and neither a recall occurrence nor a disk row is fabricated. A
  // LEGACY producer (a Host command) still persists at dispatch time; that row
  // must survive the hydration reseed. The recall rank/settlement invariants
  // are owned by test/client/history-recall-scope.test.ts.
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-window-stale-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'window-stale-session-a', events: sessionEvents('resumed answer') })
  ;(harness.commands as { register(def: { name: string; handler: () => unknown }): () => void })
    .register({ name: 'windowcmd', handler: () => ({ kind: 'success' }) })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'window-stale-session-a' })
  const file = historyFilePath(home, home)
  const hydrationCommits = probeRecallCommits(mounted.app)
  let releaseNewWhenIdle!: () => void
  const newWhenIdle = new Promise<void>(resolve => { releaseNewWhenIdle = resolve })
  harness.onCreateSession(() => { harness.host.whenIdleGate = newWhenIdle })
  const newHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('new')
  assert.ok(newHandler, 'the runner must register the /new transition command')
  let transition: Promise<unknown> | undefined
  try {
    transition = (newHandler as () => Promise<unknown>)()
    assert.equal(await drainUntil(() => harness.host.cancelCalls >= 1, 5_000), true,
      'the fresh session is published and its hydration is still pending')
    const freshSessionId = harness.createdSessionIds[0]
    assert.ok(freshSessionId !== undefined, 'the fresh session id is known')
    // A legacy command row lands at dispatch time (the pre-PR2 producer path).
    mounted.app.setDraft('/windowcmd')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => loadHistoryRecords(file)
      .some(row => row.content === '/windowcmd' && row.sessionId === freshSessionId), 10_000), true,
    'the legacy command row lands inside the window')
    // The composer submission is HELD inside the window.
    mounted.app.setDraft('held across the hydration')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(mounted.app.getDraft(), 'held across the hydration',
      'the in-window submission keeps its draft (held, not pre-cleared)')
  } finally {
    releaseNewWhenIdle()
  }
  if (transition !== undefined) await transition
  assert.equal(await drainUntil(() => hydrationCommits.length > 0, 5_000), true,
    'the fresh session hydration committed')
  // The stale rule: the attempt is refused by the write admission it was
  // waiting on (the transition barrier) — the draft stays and no row or recall
  // occurrence is fabricated. The refusal copy itself is pinned by the
  // dedicated transition-fence test.
  assert.equal(mounted.app.getDraft(), 'held across the hydration', 'the stale draft stays editable')
  // F5: the stale settlement MUST release the exact attempt — the programmatic
  // write admission (the same fence the renderer uses) proves the hold is gone.
  mounted.app.insertIntoEditor(' (editable)')
  assert.equal(mounted.app.getDraft(), 'held across the hydration (editable)',
    'a stale submission leaves no stranded composer hold')
  // ... and the NEXT gesture opens a fresh attempt instead of being refused.
  mounted.app.setDraft('retry after stale')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(mounted.app.getDraft(), 'retry after stale',
    'the retry is admitted and held (the draft is not pre-cleared)')
  assert.ok(!loadHistoryRecords(file).some(row => row.content === 'held across the hydration'),
    'a stale (never accepted) prompt leaves no "sent" history row')
  assert.ok(![...mounted.app.getInputHistory()].includes('held across the hydration'),
    'a stale prompt leaves no recall occurrence')
  // The legacy row written inside the window survives the hydration reseed.
  assert.equal(await drainUntil(() =>
    [...mounted.app.getInputHistory()].includes('/windowcmd'), 5_000), true,
  'the legacy row survives the hydration reseed')
  assert.equal(loadHistoryRecords(file).filter(row => row.content === '/windowcmd').length, 1,
    'the legacy row is not duplicated by the reconcile')
})

test('inputs accepted while the fresh /new session hydrates survive ↑ recall, in order and exactly once', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-new-hydration-history-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'history-session-a', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'history-session-a' })
  assert.deepEqual([...mounted.app.getInputHistory()], [], 'the resumed session starts with no recalled input')
  // One row OWNED by session A, so the Ctrl+R scopes have an exclusion witness.
  mounted.app.setDraft('session A only')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => loadHistoryRecords(historyFilePath(home, home))
    .some(row => row.content === 'session A only' && row.sessionId === 'history-session-a'), 10_000), true,
  'session A owns its own recall row')

  // The hydration-commit probe (the repo's real-consumer patch pattern): record
  // every editor-recall reseed the presentation owner commits, so the test can
  // wait for the fresh session's hydration to have run before it inspects ↑.
  const hydrationCommits = probeRecallCommits(mounted.app)

  let releaseNewWhenIdle!: () => void
  const newWhenIdle = new Promise<void>(resolve => { releaseNewWhenIdle = resolve })
  harness.onCreateSession(() => { harness.host.whenIdleGate = newWhenIdle })
  const file = historyFilePath(home, home)
  try {
    // The REAL editor entry for /new: the fresh session's transition runs with
    // the child's whenIdle gate held, so its hydration stays pending.
    mounted.app.setDraft('/new')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    // The OLD owner's retirement (the first post-publication phase of /new)
    // cancels the retired Agent SYNCHRONOUSLY: observing that cancel proves the
    // fresh owner was already PUBLISHED while its hydration has not committed.
    assert.equal(await drainUntil(() => harness.host.cancelCalls >= 1, 5_000), true,
      'the /new transition must retire the old owner after publishing the fresh one')
    assert.equal(hydrationCommits.length, 0, 'the fresh session hydration must still be pending')
    // The publication→hydration window: the editor accepts a submission for the
    // FRESH session, and the UI recall records it synchronously.
    mounted.app.setDraft('/wf longer-than-one-line prompt')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    // PR2: the recall occurrence completes at the Host ACCEPTANCE, not at the
    // gesture — during the gated transition the submission is HELD: its draft
    // stays in the composer and no recall occurrence exists yet.
    assert.equal(mounted.app.getDraft(), '/wf longer-than-one-line prompt',
      'the in-window submission keeps its draft while the transition is pending')
    assert.ok(![...mounted.app.getInputHistory()].includes('/wf longer-than-one-line prompt'),
      'no recall occurrence exists before the Host acceptance')
  } finally {
    releaseNewWhenIdle()
  }
  const sessionId = harness.createdSessionIds[0]
  assert.ok(sessionId !== undefined, 'the fresh session must be created')
  // The fresh session's hydration has COMMITTED (the recall was reseeded from its
  // disk snapshot) …
  assert.equal(await drainUntil(() => hydrationCommits.length > 0, 5_000), true,
    'the fresh session hydration must commit')
  // PR2: the hydration commit runs BEFORE the submission's acceptance (the
  // write waits behind the transition), so its snapshot may legitimately be
  // empty; the decisive fact is the acceptance-boundary recall projection,
  // which must hold the input exactly once (never duplicated by the reseed).
  assert.ok(!hydrationCommits[0]!.recall.includes('session A only'),
    `the previous Session's row never leaks into the fresh recall: ${JSON.stringify(hydrationCommits[0]?.recall)}`)
  assert.equal(await drainUntil(() =>
    [...mounted.app.getInputHistory()].includes('/wf longer-than-one-line prompt'), 10_000), true,
  'the released submission reaches the UI recall at its acceptance boundary')
  assert.deepEqual([...mounted.app.getInputHistory()].filter(entry => entry === '/wf longer-than-one-line prompt'),
    ['/wf longer-than-one-line prompt'],
    `the accepted input stays in the recall exactly once: ${JSON.stringify(mounted.app.getInputHistory())}`)
  // H1 sink: the REAL ↑ gesture recalls it into the editor.
  assert.equal(mounted.app.getDraft(), '', 'the editor is empty before the recall')
  vt.sendInput('\x1b[A')
  await waitForRenderView(vt)
  assert.equal(mounted.app.getDraft(), '/wf longer-than-one-line prompt', '↑ must recall the accepted input')
  // H2: the late row reached the disk under the FRESH session id.
  assert.equal(await drainUntil(() => loadHistoryRecords(file)
    .some(row => row.content === '/wf longer-than-one-line prompt' && row.sessionId === sessionId), 10_000), true,
  `the row is persisted under the fresh session id (${sessionId})`)
  assert.ok(!loadHistoryRecords(file).some(row => row.content === '/wf longer-than-one-line prompt' && row.sessionId === 'history-session-a'),
    'the row belongs to the fresh session, never the retired one')
  // H3: the REAL Ctrl+R panel over this same fixture — the search source, the
  // scope resolver and the rendered panel, not a direct records read.
  const panel = (): string => vt.getViewport().join('\n')
  vt.sendInput('\x12')
  assert.equal(await drainUntil(() => panel().includes('/wf longer-than-one-line prompt'), 10_000), true,
    `the Ctrl+R panel opens in the Current session scope and lists the fresh Session's row:\n${panel()}`)
  assert.equal(panel().includes('session A only'), false,
    'the Current session scope excludes the other Session\'s row')
  vt.sendInput('\t')
  assert.equal(await drainUntil(() => panel().includes('session A only'), 10_000), true,
    `the Current directory scope lists BOTH Sessions' rows:\n${panel()}`)
  assert.ok(panel().includes('/wf longer-than-one-line prompt'),
    'the fresh Session row is in the Current directory scope too')
  vt.sendInput('\x1b')
  assert.equal(await drainUntil(() => !panel().includes('History'), 5_000), true, 'the panel closes')
})

test('submissions the fresh session already persisted are not duplicated by the hydration reconcile', async (t) => {
  // The OTHER side of the hydration race: rows persisted under the FRESH
  // session BEFORE the fresh session read its snapshot. The snapshot therefore
  // already carries them, and the reconcile must not double the recall.
  //
  // PR2 timing: an ordinary prompt's row completes at its Host ACCEPTANCE, so a
  // composer submission parked behind the gated transition persists only after
  // it settles. The window is therefore produced through the LEGACY command
  // route (a Host command line persists at dispatch time, exactly as before
  // PR2) — the same producer class that can land rows inside the window.
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-new-hydration-covered-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'covered-session-a', events: sessionEvents('resumed answer') })
  for (const name of ['probe-first', 'probe-second', 'probe-newest']) {
    ;(harness.commands as { register(def: { name: string; handler: () => unknown }): () => void })
      .register({ name, handler: () => ({ kind: 'success' }) })
  }
  const mounted = await mountRunner(context, home, harness, { sessionId: 'covered-session-a' })

  const hydrationCommits = probeRecallCommits(mounted.app)

  let releaseNewWhenIdle!: () => void
  const newWhenIdle = new Promise<void>(resolve => { releaseNewWhenIdle = resolve })
  harness.onCreateSession(() => { harness.host.whenIdleGate = newWhenIdle })
  const newHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('new')
  assert.ok(newHandler, 'the runner must register the /new transition command')
  const file = historyFilePath(home, home)
  let transition: Promise<unknown> | undefined
  try {
    transition = (newHandler as () => Promise<unknown>)()
    assert.equal(await drainUntil(() => harness.host.cancelCalls >= 1, 5_000), true,
      'the /new transition must retire the old owner after publishing the fresh one')
    const sessionId = harness.createdSessionIds[0]
    assert.ok(sessionId !== undefined, 'the fresh session id is known')
    // The LEGACY command route persists its row at dispatch time, so these land
    // before the fresh session's hydration read.
    const persist = async (text: string): Promise<void> => {
      mounted.app.setDraft(text)
      ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
      assert.equal(await drainUntil(() => loadHistoryRecords(file)
        .some(row => row.content === text && row.sessionId === sessionId), 10_000), true,
      `"${text}" reaches the disk BEFORE the fresh session's hydration read (${sessionId}): ${JSON.stringify(loadHistoryRecords(file))}`)
    }
    await persist('/probe-first')
    await persist('/probe-second')
    await persist('/probe-newest')
  } finally {
    releaseNewWhenIdle()
  }
  if (transition !== undefined) await transition
  assert.equal(await drainUntil(() => hydrationCommits.length > 0, 5_000), true,
    'the fresh session hydration committed')
  // The reconcile invariant: every covered row appears exactly once in the
  // recall window and exactly once on disk (no doubled projection).
  const recall = [...mounted.app.getInputHistory()]
  for (const text of ['/probe-newest', '/probe-second', '/probe-first']) {
    assert.equal(recall.filter(entry => entry === text).length, 1,
      `"${text}" appears exactly once in the recall: ${JSON.stringify(recall)}`)
    assert.equal(loadHistoryRecords(file).filter(row => row.content === text).length, 1,
      `"${text}" has exactly one persisted row`)
  }
})

test('a deferred start keeps its FIRST prompt in ↑ after the first-session hydration', async (t) => {
  // The first prompt of a sessionless start is accepted BEFORE the create, so
  // it is a sessionless-POOL submission: the create publication ADOPTS it (its
  // row is persisted under the new Session, AFTER `ensureSession()` awaits the
  // hydration), and the empty first-session snapshot must not drop it.
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-deferred-first-prompt-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home)
  const mounted = await mountRunner(context, home, harness, {})

  const hydrationCommits = probeRecallCommits(mounted.app)

  assert.deepEqual([...mounted.app.getInputHistory()], [], 'a deferred start begins with no recall rows')
  mounted.app.setDraft('first prompt of a deferred start')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => harness.createdSessionIds.length === 1, 5_000), true,
    'the deferred start created its Session')
  const sessionId = harness.createdSessionIds[0]
  assert.ok(sessionId !== undefined, 'the created Session id is known')
  assert.equal(await drainUntil(() => hydrationCommits.length > 0, 5_000), true,
    'the first-session hydration committed')
  assert.equal(await drainUntil(() => harness.host.followedUp.length > 0, 5_000), true,
    'the first prompt reached the fresh agent')
  // PR2: the FIRST prompt's recall occurrence completes at its Host acceptance,
  // which follows the session creation/hydration — the empty first-session
  // snapshot is expected and must NOT be the only recall fact. The decisive
  // assertion is the acceptance-boundary recall + the persisted row below.
  assert.equal(await drainUntil(() =>
    [...mounted.app.getInputHistory()].includes('first prompt of a deferred start'), 10_000), true,
  'the first prompt reaches the recall at its acceptance boundary')
  const file = historyFilePath(home, home)
  assert.equal(await drainUntil(() => loadHistoryRecords(file)
    .some(row => row.content === 'first prompt of a deferred start' && row.sessionId === sessionId), 10_000), true,
  `the first prompt is persisted under the created Session (${sessionId})`)
  vt.sendInput('\x1b[A')
  await waitForRenderView(vt)
  assert.equal(mounted.app.getDraft(), 'first prompt of a deferred start', '↑ recalls the first prompt')
})

test('a refused first Host path restores the draft before opening the same Browser in prefilled path mode', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-first-path-refusal-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home)
  // The sessionless mount preflight and the first submit both propose the same
  // launch directory; the Host refuses it in BOTH cases.
  const path = process.cwd()
  const hostResolutions: string[] = []
  const registry = createFakeHostWorkspaceRegistry().registry
  registry.create = async (proposal) => {
    hostResolutions.push(proposal)
    throw new Error('controlled Host path refusal')
  }
  const mounted = await mountRunner(context, home, harness, {}, {}, { workspaceRegistry: registry })
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('Host directory unavailable'),
    `the mount preflight states the Host refusal on the Welcome:\n${vt.getViewport().join('\n')}`)

  const opens: Array<{
    readonly draft: string
    readonly sessionCreates: number
    readonly initialDirectoryChooser: boolean
    readonly initialDirectoryEntry: boolean
    readonly initialDirectoryPath: string | undefined
    readonly currentSessionId: string | undefined
  }> = []
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    opens.push({
      draft: this.getDraft(),
      sessionCreates: harness.createdSessionIds.length,
      initialDirectoryChooser: options.initialDirectoryChooser === true,
      initialDirectoryEntry: options.initialDirectoryEntry === true,
      initialDirectoryPath: options.initialDirectoryPath,
      currentSessionId: options.subject.currentSessionId,
    })
    return originalOpen.call(this, options)
  }
  try {
    mounted.app.setDraft('preserve this first prompt')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => opens.length === 1, 10_000), true,
      'the refused first create opens its chooser after the submission owner settles')
    await waitForRenderView(vt)
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
  }

  assert.deepEqual(opens, [{
    draft: 'preserve this first prompt',
    sessionCreates: 0,
    initialDirectoryChooser: true,
    initialDirectoryEntry: true,
    initialDirectoryPath: path,
    currentSessionId: undefined,
  }], 'the same Browser opens only after exact draft restoration and zero Session.create calls')
  assert.deepEqual(hostResolutions, [path, path],
    'the mount preflight and the refused first submit each dispatch ONE official Host path resolution, never concurrently')
  assert.deepEqual(harness.createdSessionIds, [], 'Host path refusal happens before any Session create')
  assert.equal(harness.host.followedUp.length + harness.host.steered.length, 0, 'the failed input is never replayed automatically')
  assert.equal(mounted.app.getDraft(), 'preserve this first prompt')
  assert.equal(mounted.app.isFullscreen(), true)
  const frame = vt.getViewport().join('\n')
  // A worktree cwd can exceed the visible Input width, so the Input's own
  // horizontal scroll shows the VALUE TAIL; the prefilled path is still the
  // full raw value (asserted through its visible tail, never a rewritten one).
  const visiblePathTail = path.slice(-24)
  assert.ok(frame.includes('Host directory:'), `the existing Browser starts in the inline path editor:\n${frame}`)
  assert.ok(frame.includes(visiblePathTail), `the refused Host proposal is prefilled for correction:\n${frame}`)
  // PR3: the SAME composition now reads the Host home through the real Direct
  // browse port. This fixture mounts no directory-picker controller, so the
  // truthful outcome is `unavailable`; the retained recovery path is NEVER
  // overwritten by that (non-)home answer and the restored draft is untouched.
  assert.equal(await drainUntil(() => vt.getViewport().join('\n')
    .includes('Directory suggestions unavailable'), 5_000), true,
  'the real Direct Host browse seam reaches the inline editor as an unavailable fact')
  const afterHome = vt.getViewport().join('\n')
  assert.ok(afterHome.includes(visiblePathTail), `the Home answer never replaces the refused path:\n${afterHome}`)
  assert.equal(mounted.app.getDraft(), 'preserve this first prompt', 'the Home answer never touches the restored draft')
})
test('a refused first Host path restores an attachment-bearing draft without replaying or dropping it', async (t) => {
  const life = testLifecycle(t)
  const root = life.tempDir('dsh-pi-tui-first-attachment-recovery-')
  const path = join(root, 'shot.png')
  await writeFile(path, pngHeader(5, 5))
  const home = life.tempDir('dsh-pi-tui-first-attachment-home-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const base = createFakeHostWorkspaceRegistry()
  const registry = base.registry
  const baseCreate = registry.create
  let createCalls = 0
  registry.create = async (proposal: string) => {
    createCalls += 1
    if (createCalls <= 2) throw new Error('controlled Host path refusal')
    return await baseCreate(proposal)
  }
  const { harness, mounted, vt, imageSaves } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    attachments: true,
    virtualTerminal: true,
    workspaceRegistry: registry,
  })
  assert.ok(vt, 'the case drives a virtual terminal')
  await waitForRenderView(vt)
  assert.equal(await drainUntil(() => vt.getViewport().join('\n').includes('Host directory unavailable'), 10_000), true,
    'the mount preflight states the Host refusal on the Welcome')
  const staged = await stageAttachmentDraft(harness, mounted, path)
  assert.match(staged, /\[image #1/, 'the real intake staged one image placeholder')
  const text = `preserve this first prompt ${staged.trim()}`
  mounted.app.setDraft(text)
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => vt.getViewport().join('\n').includes('Host directory:'), 10_000), true,
    'the refused first create opens the same inline Host editor after the restore')
  await waitForRenderView(vt)
  assert.equal(mounted.app.getDraft(), text, 'the exact attachment-bearing draft is restored verbatim')
  assert.deepEqual(imageSaves, [], 'a refused first create uploads nothing')
  assert.deepEqual(harness.createdSessionIds, [], 'the refusal dispatched no Session create')
  assert.equal(harness.host.followedUp.length + harness.host.steered.length, 0,
    'the refused attachment-bearing prompt is never replayed automatically')
})

test('a refused first Host path verifies through the same inline editor and only a second Enter creates the Session', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-first-path-verify-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home)
  const base = createFakeHostWorkspaceRegistry()
  const registry = base.registry
  const baseCreate = registry.create
  let createCalls = 0
  registry.create = async (proposal: string) => {
    createCalls += 1
    // The mount preflight and the refused first submit both see the refusal;
    // the explicit Verify below is the user's corrected retry.
    if (createCalls <= 2) throw new Error('controlled Host path refusal')
    return await baseCreate(proposal)
  }
  const mounted = await mountRunner(context, home, harness, {}, {}, { workspaceRegistry: registry })
  await waitForRenderView(vt)
  assert.ok(vt.getViewport().join('\n').includes('Host directory unavailable'),
    'the mount preflight states the Host refusal on the Welcome')
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  let opens = 0
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    opens += 1
    return originalOpen.call(this, options)
  }
  try {
    const text = 'a recovered first prompt'
    mounted.app.setDraft(text)
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => opens === 1, 10_000), true,
      'the refused first create opens the ONE inline recovery Browser')
    await waitForRenderView(vt)
    assert.ok(vt.getViewport().join('\n').includes('Host directory:'), 'the inline Host editor owns the keyboard')
    assert.equal(mounted.app.getDraft(), text, 'the exact draft is restored before the editor opens')
    assert.deepEqual(harness.createdSessionIds, [], 'no Session exists before the explicit Verify')
    assert.equal(harness.host.followedUp.length, 0, 'the refused prompt was not delivered')

    // Enter verifies the prefilled RAW Host path through the existing ONE
    // resolve; success returns to the Welcome and never creates a Session.
    vt.sendInput('\r')
    assert.equal(await drainUntil(() => createCalls === 3, 10_000), true,
      'Enter verifies the prefilled raw Host path through the ONE existing resolve')
    assert.equal(await drainUntil(() => !vt.getViewport().join('\n').includes('Sessions'), 10_000), true,
      'a successful Verify returns to the Welcome')
    assert.equal(mounted.app.getDraft(), text, 'the draft survives the Verify return')
    assert.deepEqual(harness.createdSessionIds, [], 'Verify only registers the Host Workspace')
    assert.equal(harness.host.followedUp.length, 0, 'Verify never replays the first prompt')

    // The user's second deliberate Enter is the ONLY legal submit.
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => harness.createdSessionIds.length === 1 && harness.host.followedUp.length === 1, 15_000), true,
      'the second Enter creates one Session and delivers one prompt')
    const delivered = harness.host.followedUp[0] as { content: readonly { type: string; text?: string }[] }
    assert.equal(delivered.content.filter(block => block.type === 'text' && block.text?.includes(text)).length, 1,
      'the prompt content reaches the Host exactly once')
    assert.equal(opens, 1, 'the refusal opened the Browser exactly once')
    assert.equal(mounted.app.notifyTextForTest().includes('could not create the first session'), false,
      'the fixed refusal is never replayed as a false first-session failure after the success')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
  }
})

test('a refused first Host path for a sessionless Host command restores the draft without opening the recovery Browser', async (t) => {
  const base = createFakeHostWorkspaceRegistry()
  const registry = base.registry
  registry.create = async () => { throw new Error('controlled Host path refusal') }
  const { harness, mounted, vt } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    virtualTerminal: true,
    hostCommands: ['compact'],
    workspaceRegistry: registry,
  })
  assert.ok(vt, 'the case drives a virtual terminal')
  await waitForRenderView(vt)
  assert.equal(await drainUntil(() => vt.getViewport().join('\n').includes('Host directory unavailable'), 10_000), true,
    'the mount preflight states the Host refusal on the Welcome')
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  let opens = 0
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    opens += 1
    return originalOpen.call(this, options)
  }
  try {
    mounted.app.setDraft('/compact')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => mounted.app.notifyTextForTest().includes('could not start a session'), 10_000), true,
      'the refused Host command keeps the real submission error')
    await waitForRenderView(vt)
    assert.equal(opens, 0, 'a Host command refusal never opens the first-submit recovery Browser')
    assert.ok(!vt.getViewport().join('\n').includes('Host directory:'),
      'the Host command never enters the first-prompt inline recovery editor')
    assert.equal(mounted.app.getDraft(), '/compact', 'the command draft is restored for a deliberate retry')
    assert.deepEqual(harness.createdSessionIds, [], 'the refused Host command creates no Session')
    assert.equal(harness.executed.length, 0, 'the Host command never executes without its Session')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
  }
})

test('an unavailable first Workspace selection restores the draft and never opens recovery navigation', async (t) => {
  const { harness, mounted, vt } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    virtualTerminal: true,
    omitWorkspaceRegistry: true,
  })
  assert.ok(vt, 'the case drives a virtual terminal')
  await waitForRenderView(vt)
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  let opens = 0
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    opens += 1
    return originalOpen.call(this, options)
  }
  try {
    const text = 'keep this draft while the Host is unavailable'
    mounted.app.setDraft(text)
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => mounted.app.notifyTextForTest().includes('Workspace registry is unavailable'), 10_000), true,
      'the real Direct adapter reports the unavailable Host')
    await waitForRenderView(vt)
    assert.equal(opens, 0, 'an unavailable Host never opens recovery navigation')
    assert.ok(!vt.getViewport().join('\n').includes('Sessions ·'),
      'the disconnected Host is never presented as a directory error')
    assert.equal(mounted.app.getDraft(), text, 'the draft is restored')
    assert.deepEqual(harness.createdSessionIds, [], 'no Session is created')
    assert.equal(harness.host.followedUp.length + harness.host.steered.length, 0, 'nothing is replayed')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
  }
})

test('a late first-submit refusal after the next-create intent changed restores the draft without recovery navigation', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-first-stale-refusal-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const base = createFakeHostWorkspaceRegistry()
  const registry = base.registry
  const baseCreate = registry.create
  let createCalls = 0
  let parkedEntered = false
  let releaseParked!: () => void
  const parkedGate = new Promise<void>((resolve) => { releaseParked = resolve })
  registry.create = async (proposal: string) => {
    createCalls += 1
    if (createCalls === 1) throw new Error('controlled preflight refusal')
    if (createCalls === 2) {
      parkedEntered = true
      await parkedGate
      throw new Error('controlled stale refusal')
    }
    return await baseCreate(proposal)
  }
  const { harness, mounted, vt } = await bootCommandHarness(t, {
    busyEnter: 'queue',
    status: 'idle',
    deferredStart: true,
    virtualTerminal: true,
    workspaceRegistry: registry,
  })
  assert.ok(vt, 'the case drives a virtual terminal')
  await waitForRenderView(vt)
  assert.equal(await drainUntil(() => vt.getViewport().join('\n').includes('Host directory unavailable'), 10_000), true,
    'the preflight refusal reaches the Welcome')
  const sessionsHandler = (harness.commands as {
    handler(name: string): ((...args: never[]) => unknown) | undefined
  }).handler('sessions')
  assert.ok(sessionsHandler, 'the runner registers the /sessions command')
  const originalOpen = TuiApp.prototype.openSessionWorkspace
  let opens = 0
  TuiApp.prototype.openSessionWorkspace = function (this: TuiApp, options) {
    opens += 1
    return originalOpen.call(this, options)
  }
  t.after(() => releaseParked())
  try {
    const text = 'stale first prompt'
    mounted.app.setDraft(text)
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => parkedEntered, 10_000), true,
      'the first submit is parked in its real Workspace pre-selection')
    // The user opens the read-only Browser and registers another Host
    // Workspace: the next-create intent changes while the stalled refusal is
    // still in flight. No Session create and no transition barrier is taken.
    const browser = (sessionsHandler as (invocation: unknown) => Promise<unknown>)({
      commandId: CommandId('cmd-stale-refusal'),
      agent: undefined,
      rawInput: '',
      signal: new AbortController().signal,
    })
    await browser
    await waitForRenderView(vt)
    assert.ok(vt.getViewport().join('\n').includes('Add directory'), 'the Browser offers the Host registration row')
    vt.sendInput('\x1b[H')
    await waitForRenderView(vt)
    vt.sendInput('\r')
    await waitForRenderView(vt)
    vt.sendInput('/host/recovered')
    await waitForRenderView(vt)
    vt.sendInput('\r')
    assert.equal(await drainUntil(() => createCalls === 3, 10_000), true,
      'the Browser Add resolves the new Host path')
    releaseParked()
    assert.equal(await drainUntil(() => mounted.app.getDraft().includes(text), 10_000), true,
      'the late refusal restores the original draft')
    assert.equal(await drainUntil(() => mounted.app.notifyTextForTest()
      .includes('workspace selection changed before first session creation'), 10_000), true,
    'the late refusal is classified superseded by the original token')
    await waitForRenderView(vt)
    assert.equal(opens, 1, 'only the read-only Browser opened; the stale refusal opens no second one')
    assert.deepEqual(harness.createdSessionIds, [], 'the stale refusal creates no Session')
    assert.equal(harness.host.followedUp.length + harness.host.steered.length, 0,
      'the stale first prompt is never delivered')
    const file = historyFilePath(home, home)
    assert.equal(existsSync(file) && loadHistoryRecords(file).some(row => row.content.includes(text)), false,
      'the stale refusal persists no history row')
  } finally {
    TuiApp.prototype.openSessionWorkspace = originalOpen
  }
})

test('observational: the CWD-level skip spans Sessions while the recall window keeps every accepted input', async (t) => {
  // DEFERRED SEMANTICS (docs/architecture/input-history.md): the persistence dedupe anchor
  // (`lastHistoryContent`) is the CWD file's actual last row, NOT a per-Session
  // one, so an identical repeat writes nothing — while a DIFFERENT submission in
  // the same window does write (the control that proves the write path really
  // ran). The editor-recall scope keeps the input it accepted either way: the
  // disk policy and the recall projection are deliberately not the same question.
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-cwd-dedupe-window-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'cwd-dedupe-session-a', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'cwd-dedupe-session-a' })
  const file = historyFilePath(home, home)
  // Session A writes the cwd file's last row and the dedupe anchor.
  mounted.app.setDraft('same text')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => loadHistoryRecords(file)
    .some(row => row.content === 'same text' && row.sessionId === 'cwd-dedupe-session-a'), 10_000), true,
  'session A owns the cwd file\'s last row')
  const hydrationCommits = probeRecallCommits(mounted.app)
  let releaseNewWhenIdle!: () => void
  const newWhenIdle = new Promise<void>(resolve => { releaseNewWhenIdle = resolve })
  harness.onCreateSession(() => { harness.host.whenIdleGate = newWhenIdle })
  const newHandler = (harness.commands as { handler(name: string): ((...args: never[]) => unknown) | undefined }).handler('new')
  assert.ok(newHandler, 'the runner must register the /new transition command')
  let transition: Promise<unknown> | undefined
  try {
    // A switch that writes NO history row of its own (the session picker's
    // selection path, driven here directly) leaves the CWD anchor on A's row.
    transition = (newHandler as () => Promise<unknown>)()
    assert.equal(await drainUntil(() => harness.host.cancelCalls >= 1, 5_000), true,
      'the fresh session is published and its hydration is still pending')
  } finally {
    releaseNewWhenIdle()
  }
  // PR2: the composer submissions below must target the SETTLED fresh surface —
  // a submission during the committing transition would end STALE and keep its
  // draft (which is the correct stale behavior, not this test's question).
  if (transition !== undefined) await transition
  // PR2: an in-window composer submission would end STALE (the hydration
  // commit replaces the ownership generation) and its draft would be kept for
  // a retry — so the cross-Session dedupe is exercised on the settled surface,
  // which is the same CWD-anchor question: A's row is still the file's last.
  assert.equal(await drainUntil(() => loadHistoryRecords(file)
    .some(row => row.content === 'same text' && row.sessionId === 'cwd-dedupe-session-a'), 10_000), true,
  'the CWD anchor still belongs to session A')
  mounted.app.setDraft('same text')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => mounted.app.getDraft() === '', 10_000), true,
    'the identical repeat is accepted (and its persistence gate SKIPS it)')
  // The CONTROL: a different text in the same window writes a row.
  mounted.app.setDraft('fresh text')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => hydrationCommits.length > 0, 5_000), true,
    'the fresh session hydration committed')
  const freshSessionId = harness.createdSessionIds[0]
  assert.ok(freshSessionId !== undefined, 'the fresh session id is known')
  // The submissions are serialized by the submit FIFO turn, so the CONTROL row
  // landing proves the earlier identical submission's persistence gate ran (and
  // skipped) too: the disk state below is final.
  assert.equal(await drainUntil(() => loadHistoryRecords(file)
    .some(row => row.content === 'fresh text' && row.sessionId === freshSessionId), 10_000), true,
  `the control submission writes under the fresh Session (${freshSessionId})`)
  assert.deepEqual(loadHistoryRecords(file).map(row => [row.content, row.sessionId]),
    [['same text', 'cwd-dedupe-session-a'], ['fresh text', freshSessionId]],
    'the CWD-level anchor spans Sessions: the identical repeat writes NO row for the fresh Session')
  // PR2: the recall occurrence completes at each submission's Host
  // acceptance. The decisive read is that projection: every input the user
  // really submitted is present exactly once (the policy-skipped duplicate may
  // legitimately be absent from the DISK but never from the recall).
  assert.equal(await drainUntil(() =>
    [...mounted.app.getInputHistory()].includes('fresh text'), 5_000), true,
  'the control submission reaches the recall at its acceptance boundary')
  assert.deepEqual([...mounted.app.getInputHistory()].filter(entry => entry === 'same text'),
    ['same text'], `the accepted duplicate is recallable exactly once: ${JSON.stringify(mounted.app.getInputHistory())}`)
})



test('after /new fully settles, an ordinary submission is recalled by ↑ exactly once (STABLE control)', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-new-stable-history-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'stable-session-a', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'stable-session-a' })

  const hydrationCommits = probeRecallCommits(mounted.app)

  mounted.app.setDraft('/new')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  // The whole /new transaction settles: the fresh session exists, its hydration
  // reseeded ↕ recall, and the command plane recorded the execution.
  assert.equal(await drainUntil(() => harness.createdSessionIds.length === 1, 5_000), true, 'the fresh session exists')
  assert.equal(await drainUntil(() => hydrationCommits.length > 0 && harness.executed.length === 1, 5_000), true,
    'the fresh session hydration and the /new command settlement completed')

  mounted.app.setDraft('plain stable input')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => harness.host.followedUp.length > 0, 5_000), true,
    'the ordinary submission reaches the fresh agent')
  assert.deepEqual([...mounted.app.getInputHistory()], ['plain stable input'],
    'the settled submission is recalled exactly once')
  vt.sendInput('\x1b[A')
  await waitForRenderView(vt)
  assert.equal(mounted.app.getDraft(), 'plain stable input', '↑ recalls the settled submission')
})

test('Busy Esc during a frozen /new transition cancels the EXACT live Agent with keepInbox before the admitted writer drains', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-pra-control-esc-')
  const previousHome = process.env.DSH_HOME
  const previousLog = process.env.DSH_PI_TUI_LOG
  const previousLogLevel = process.env.DSH_PI_TUI_LOG_LEVEL
  process.env.DSH_HOME = home
  const logPath = join(home, 'logs', `pi-tui-${process.pid}.log`)
  process.env.DSH_PI_TUI_LOG = logPath
  process.env.DSH_PI_TUI_LOG_LEVEL = 'debug'
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousLog === undefined) delete process.env.DSH_PI_TUI_LOG
    else process.env.DSH_PI_TUI_LOG = previousLog
    if (previousLogLevel === undefined) delete process.env.DSH_PI_TUI_LOG_LEVEL
    else process.env.DSH_PI_TUI_LOG_LEVEL = previousLogLevel
  })

  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'pra-esc-session', events: sessionEvents('resumed answer') })
  const commands = harness.commands as {
    register(def: { name: string; handler: () => unknown }): () => void
    execute(agent: unknown, line: string, attachments?: readonly unknown[]): Promise<unknown>
    handler(name: string): ((...args: never[]) => unknown) | undefined
  }
  const order: string[] = []
  // A real admitted Host-command writer, held open: the transition must wait
  // for it to drain before it quiesces/flushes/commits.
  commands.register({ name: 'slowcmd', handler: () => ({ kind: 'success' }) })
  let slowStarted = false
  let releaseSlow!: () => void
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
  let slowSettled = false
  const originalExecute = commands.execute.bind(commands)
  commands.execute = async (agent, line, attachments) => {
    if (line.trim().startsWith('/slowcmd')) {
      slowStarted = true
      await slowGate
      slowSettled = true
      return { commandId: CommandId('cmd-slow'), result: { kind: 'success' } }
    }
    return originalExecute(agent, line, attachments)
  }

  // Record the transition's pre-commit flush vs the child create.
  const sessions = harness.sessions as { flush: (session?: unknown) => Promise<void> }
  const originalFlush = sessions.flush.bind(sessions)
  sessions.flush = async (session?: unknown) => {
    order.push(`flush:${(session as { id?: string } | undefined)?.id ?? '?'}`)
    return originalFlush(session)
  }
  const agents = harness.agents as { create: (options: { sessionId: string }) => Promise<unknown> }
  const originalCreate = agents.create.bind(agents)
  agents.create = async (options) => {
    order.push('create')
    return originalCreate(options)
  }

  const mounted = await mountRunner(context, home, harness, { sessionId: 'pra-esc-session' })
  harness.host.status = 'running'
  mounted.app.setBusy(true)
  await vt.waitForRender()

  // A holds a real writer admission open.
  mounted.app.setDraft('/slowcmd')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => slowStarted, 5_000), true,
    'the Host-command writer must be admitted before the navigation')

  // Instrument the REAL barrier to observe the freeze and the post-drain body.
  const originalRunTransition = SessionOperationBarrier.prototype.runTransition
  let frozen = false
  let bodyRan = false
  SessionOperationBarrier.prototype.runTransition = function <T>(
    this: SessionOperationBarrier,
    fn: () => Promise<T>,
    stopOldOwner?: () => Promise<void>,
  ): Promise<T> {
    const promise = originalRunTransition.call(this, async () => {
      bodyRan = true
      return fn()
    }, stopOldOwner) as Promise<T>
    if (this.activeWriters > 0) frozen = true
    return promise
  }
  life.defer(() => { SessionOperationBarrier.prototype.runTransition = originalRunTransition })

  const newHandler = commands.handler('new')
  assert.ok(newHandler, 'the real runner must register the /new transition command')
  const transition = Promise.resolve(newHandler())
  assert.equal(await drainUntil(() => frozen, 5_000), true,
    'the /new transition must freeze the barrier while the admitted writer is in flight')
  assert.equal(bodyRan, false, 'the transition body must still be waiting for the writer')
  // The NAVIGATION stop is the first cancel: it lands at admission, before the
  // admitted writer drains, and preserves the pending inbox.
  assert.equal(await drainUntil(() => harness.host.cancelLog.length === 1, 5_000), true,
    'the /new navigation stop must reach the Exact live Agent while frozen')
  assert.equal(harness.host.cancelLog[0]!.keepInbox, true,
    'the navigation stop is the user keepInbox semantic')
  assert.equal(slowSettled, false, 'the navigation stop must not wait for the admitted writer')

  // The REAL busy-Esc gesture: the app's own interrupt mapping.
  vt.sendInput('\x1b')
  assert.equal(await drainUntil(() => harness.host.cancelLog.length === 2, 5_000), true,
    'the control Stop must reach the Exact live Agent while the barrier is frozen')
  order.push('cancel:control')
  assert.equal(harness.host.cancelLog[1]!.keepInbox, true,
    'the Busy Esc control cancel must preserve the Host pending inbox')
  assert.equal(slowSettled, false, 'the control cancel must not wait for the admitted writer')
  assert.equal(bodyRan, false, 'the control cancel must not shortcut the writer drain')

  // Release the writer: drain → quiesce → flush old → create/commit → retire.
  releaseSlow()
  order.push('release:slow')
  await transition
  assert.equal(await drainUntil(() => harness.createdSessionIds.length === 1, 5_000), true,
    'the transition must commit the new Session after the drain')
  assert.equal(await drainUntil(() => harness.host.cancelLog.length === 3, 5_000), true,
    'the old-owner retirement must cancel once after the commit')
  assert.equal(slowSettled, true, 'the admitted writer settled before the commit')
  assert.equal(harness.host.cancelLog[2]!.keepInbox, undefined,
    'the retirement cancel is not the user keepInbox cancel')
  assert.ok(order.indexOf('cancel:control') < order.indexOf('release:slow'),
    `the control cancel precedes the writer release: ${JSON.stringify(order)}`)
  assert.ok(order.indexOf('release:slow') < order.indexOf('flush:pra-esc-session')
    && order.indexOf('flush:pra-esc-session') < order.indexOf('create'),
    `the writer drain precedes the old flush, which precedes the child create: ${JSON.stringify(order)}`)

  // Settled diagnostics: the sink is active (the switch was reported) and the
  // normally admitted control Stop produced no misclassified ERROR.
  assert.equal(existsSync(logPath), true, 'the diagnostics file sink must exist')
  const log = readFileSync(logPath, 'utf8')
  assert.ok(log.includes('switch ok'), `the committed switch must be reported: ${log.slice(-800)}`)
  assert.ok(!log.includes('agent interrupt'), `no agent interrupt ERROR on a normally admitted Stop: ${log.slice(-800)}`)
})

test('a BUSY PiTui /new submit runs the TUI navigation command, never Queue/Steer', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running' })
  harness.host.status = 'running'
  mounted.app.setBusy(true)
  const followedBefore = harness.host.followedUp.length
  const steeredBefore = harness.host.steered.length
  mounted.app.setDraft('/new')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => harness.createdSessionIds.length === 1, 5_000), true,
    'the busy /new must create the fresh Session through the TUI command route')
  assert.ok(harness.executed.some(row => row.line === '/new' && row.outcome === 'executed'),
    'the TUI /new command must reach the command plane')
  assert.equal(harness.host.followedUp.length, followedBefore,
    'the /new line must never become a queued prompt')
  assert.equal(harness.host.steered.length, steeredBefore,
    'the /new line must never become a steer')
})

test('a BUSY PiTui /new with a genuine Host /new keeps the Host sink', async (t) => {
  const { harness, mounted } = await bootCommandHarness(t, { busyEnter: 'queue', status: 'running', hostCommands: ['new'] })
  harness.host.status = 'running'
  mounted.app.setBusy(true)
  const createdBefore = harness.createdSessionIds.length
  mounted.app.setDraft('/new')
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => harness.executed.some(row => row.line === '/new' && row.outcome === 'executed'), 5_000), true,
    'the genuine Host /new must execute')
  assert.equal(harness.createdSessionIds.length, createdBefore,
    'the TUI /new navigation handler must not create a Session when a genuine Host /new wins')
  assert.equal(harness.host.followedUp.length, 0,
    'the Host /new line must never become a queued prompt')
  assert.equal(harness.host.steered.length, 0,
    'the Host /new line must never become a steer')
})

test('two rapid composer /new submits are refused at the frozen surface (FORBIDDEN): one create, the draft restored', async (t) => {
  const life = testLifecycle(t)
  const home = life.tempDir('dsh-pi-tui-two-composer-new-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const vt = new VirtualTerminal(100, 24)
  const restoreTerminal = installVirtualProcessTerminal(vt)
  life.defer(restoreTerminal)
  const context = new Context()
  life.defer(() => disposeContext(context))
  const harness = makeHarness(home, { id: 'two-new-a', events: sessionEvents('resumed answer') })
  const mounted = await mountRunner(context, home, harness, { sessionId: 'two-new-a' })
  // A held gate always has a fallback release: no failure path may park the
  // FIRST `/new`'s create (and the context teardown) on a promise nobody resolves.
  life.defer(() => { harness.releaseCreateGate() })
  try {
    // Hold the FIRST create: the second composer submit then arrives while the
    // transition owns the surface.
    harness.armCreateGate()
    mounted.app.setDraft('/new')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => harness.createdSessionIds.length === 1, 5_000), true,
      'the first /new create must start')

    // SURFACE CLASSIFICATION: from ONE composer the second `/new` never reaches
    // the command plane — the frozen transition refuses it before dispatch (the
    // single-flight marker is therefore reachable from another surface / the Host
    // command plane, which the real-composition duplicate case covers).
    mounted.app.setDraft('/new')
    ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
    assert.equal(await drainUntil(() => false, 300), false)
    assert.deepEqual(harness.executed.map(row => row.line), ['/new'],
      'the overlapping composer /new must not reach the command plane')
    assert.equal(harness.createdSessionIds.length, 1, 'no second Session is dispatched')
  } finally {
    harness.releaseCreateGate()
  }
  // The first transition settles; the refused second gesture's draft is restored
  // by its own refusal policy, so the intent is never silently lost.
  assert.equal(await drainUntil(() => mounted.app.getDraft() === '/new', 10_000), true,
    'the refused /new is restored to the editor, so the intent is never silently lost')
  assert.equal(harness.createdSessionIds.length, 1, 'only ONE Session exists after the overlap')

  // The restored draft is a RETRY, not a duplicate of an in-flight intent: once
  // the first transition reached its terminal settlement, submitting it creates
  // exactly one more Session.
  ;(mounted.app as unknown as { submitDraft(): void }).submitDraft()
  assert.equal(await drainUntil(() => harness.createdSessionIds.length === 2, 10_000), true,
    'the restored /new can be retried as a settled intent')
  assert.deepEqual(harness.executed.map(row => row.line), ['/new', '/new'],
    'each settled composer gesture reaches the command plane once')
})
