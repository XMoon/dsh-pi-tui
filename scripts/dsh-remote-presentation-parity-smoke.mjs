#!/usr/bin/env node
/**
 * D1.3 same-Host history/live presentation parity smoke over the official
 * SessionBinding.eventSource and SessionFace.loadOlder contracts.
 *
 * @module dsh-remote-presentation-parity-smoke
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import commandsRemote from '@deepseek-ai/dsh-commands/remote'
import { apply as applyApiRemotes, inject as apiRemotesInject } from '@deepseek-ai/dsh-api-remotes'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import sessionRemote from '@deepseek-ai/dsh-api-session-controller/remote'
import subagentsRemote from '@deepseek-ai/dsh-subagent/remote'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createUserMessage, MessageId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title'
import { SqliteSessionQueryEngine } from '@deepseek-ai/dsh-session-query-sqlite'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { DirectPresentationReader } from '../src/runtime/direct/presentation-read-direct.ts'
import { RemotePresentationReader } from '../src/runtime/remote/presentation-read-remote.ts'
import {
  projectPresentationSnapshot,
  RemotePresentationReadShadow,
} from './support/presentation-read-shadow.ts'
import { projectTranscriptStructure } from '../src/tui/transcript/structure.ts'
import { summarizeWorkSpan } from '../src/tui/transcript/work-summary.ts'
import { mountConnectionClient, mountHostConnection } from './lib/dsh-client-connection-smoke.mjs'

function installModuleLoader() {
  const nodeRequire = createRequire(import.meta.url)
  const modules = new Map()
  const previousWindow = globalThis.window
  const previousLocation = globalThis.location
  const previousTransport = globalThis.__DSH_TRANSPORT__
  const requireModule = specifier => {
    if (specifier.endsWith('/client')) {
      const id = specifier.slice(0, -'/client'.length)
      const module = modules.get(id)
      if (module === undefined) throw new Error(`official Client module ${specifier} loaded before ${id}`)
      return module
    }
    return nodeRequire(specifier)
  }
  globalThis.window = {
    __ModuleLoader__: {
      load({ id, factory }) {
        if (modules.has(id)) throw new Error(`official Client module ${id} loaded twice`)
        modules.set(id, factory(requireModule))
      },
    },
  }
  globalThis.location = { hostname: 'localhost', origin: 'http://dsh-presentation-parity.local', search: '' }
  /**
   * Import one official Client bundle from whichever channel its published
   * `./client` entry selects. DSH 0.2.1-rc.1+ splits that entry into a
   * standalone Node ESM half (`node`, which never registers through
   * `__ModuleLoader__`) and a browser loader factory (`browser`/`default`).
   * A browser registration always wins; the Node namespace only fills a gap,
   * into the SAME table the registering factories resolve `/client`
   * dependencies from.
   */
  const importClient = async (specifier) => {
    const id = specifier.slice(0, -'/client'.length)
    const imported = await import(specifier)
    if (!modules.has(id)) modules.set(id, imported)
    return modules.get(id)
  }
  return {
    modules,
    importClient,
    restore() {
      if (previousWindow === undefined) delete globalThis.window
      else globalThis.window = previousWindow
      if (previousLocation === undefined) delete globalThis.location
      else globalThis.location = previousLocation
      if (previousTransport === undefined) delete globalThis.__DSH_TRANSPORT__
      else globalThis.__DSH_TRANSPORT__ = previousTransport
    },
  }
}

function provideHostPeripheralServices(ctx) {
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture' }),
    saveSelection: async () => {},
  })
  ctx.provide('llm', { listProviders: () => [{ id: 'fixture', name: 'fixture' }] })
  ctx.provide('attachments', {
    imageLimits: Object.freeze({
      maxImageBytes: 5 * 1024 * 1024,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 100 * 1024 * 1024,
      maxImagePixels: 40_000_000,
      maxImageDimension: 2000,
      mediaTypes: Object.freeze(['image/png']),
    }),
    admitPromptContent: async content => content,
  })
  ctx.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
    retirePrompt: () => {},
  })
  ctx.provide('workspaceRegistry', {})
  ctx.provide('webServer', { registerUpgrade: () => () => {}, register: () => () => {} })
}

const BOUNDARY_TURN = 35
const BOUNDARY_PATH = 'boundary-delivery.txt'
const BOUNDARY_DESCRIPTION = 'pagination boundary sentinel'
/** A non-boundary turn that carries the real mid-turn command fixture. */
const COMMAND_TURN = 58
const COMMAND_ID = 'presentation-mid-turn-command'
const COMMAND_NAME = 'model'
/** The command's Work member identity: a real process row BEFORE the command. */
const LIFETIME_TOOL_CALL = 'presentation-lifetime-call'
const LIFETIME_TOOL_ARGS = '{"command":"lifetime-work"}'
/** A numeric (in-turn automatic) compaction fixture inside its real Turn. */
const NUMERIC_TURN = 56
const NUMERIC_COMPACTION_ID = 'presentation-numeric-compaction'
const NUMERIC_COMPACTION_ERROR = 'numeric fixture failure'
/** A standalone (official `turn: null`) compaction AFTER a closed turn and
 * BEFORE the next legitimate one. */
const STANDALONE_AFTER_TURN = 57
const STANDALONE_COMPACTION_ID = 'presentation-standalone-compaction'
const STANDALONE_COMPACTION_ERROR = 'standalone fixture failure'
/** An ordinary early turn proving both sides of the same-turn delivery split:
 * a complete catalog update inside an established Work, and a claimed
 * non-whitelist Notice that stays independent. Placed far from the paged tail
 * so the existing 50-message opening-page tuning is untouched; the absolute
 * facts are asserted after full coverage on BOTH readers. */
const CONTEXT_TURN = 1
const CONTEXT_NOTICE_ID = 'presentation-context-claimed-notice'
const CONTEXT_NOTICE_TEXT = 'fixture claimed goal notice'
const CONTEXT_CATALOG_ID = 'presentation-context-catalog-update'
const CONTEXT_CATALOG_TEXT = 'fixture complete skill catalog update'
const CONTEXT_CATALOG_ENTRIES = Object.freeze([
  { name: 'parity-alpha-skill', description: 'first parity skill' },
  { name: 'parity-beta-skill', description: 'second parity skill' },
])
const CONTEXT_TOOL_A = 'presentation-context-work-a'
const CONTEXT_TOOL_B = 'presentation-context-work-b'

/**
 * Deterministic fixture clock for the durable seed. `Session.append` stamps
 * `Date.now()`, and real wall-clock milliseconds can coalesce a whole turn —
 * that would make an absolute Activity-boundary assertion vacuous. The seed
 * only needs strictly increasing event times, so advance one millisecond per
 * append and restore the real clock immediately afterwards. Production code is
 * untouched; the live transient keeps its own explicit times.
 */
function withFixtureClock(body) {
  const originalNow = Date.now
  let current = 1_700_000_000_000
  Date.now = () => {
    const value = current
    current += 1
    return value
  }
  try {
    return body()
  } finally {
    Date.now = originalNow
  }
}

function appendTurn(session, turn, text, context = false) {
  session.append('turn/start', { turn })
  if (context) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `fixture context ${turn}` }],
      // Native V4 source admission rejects the retired catch-all `plugin`
      // kind, so the rc.1 parity fixture must not manufacture it. A pure
      // fixture should not impersonate a real producer either: an unknown
      // non-empty producer kind is the documented default for opaque
      // content and keeps the ContextFormed notice semantics intact.
      // Pagination counting only looks at the event type + surface op, so
      // this preserves the window tuning.
      source: { kind: 'presentation-fixture', form: 'notice', summary: 'fixture context' },
    }), { surfaceOp: 'append' })
  }
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  if (turn === CONTEXT_TURN) {
    // This claimed non-whitelist Notice is real same-turn delivery provenance,
    // but it is an independent boundary BEFORE the Work starts: it must stay
    // visible and must not mask the catalog carriage that follows it.
    const claimedNotice = createUserMessage({
      content: [{ type: 'text', text: CONTEXT_NOTICE_TEXT }],
      source: { kind: 'tool-goal', form: 'notice', summary: 'fixture goal notice' },
    })
    session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [claimedNotice] })
    session.append('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
    session.append('user/message', claimedNotice, { surfaceOp: 'append' })
  }
  session.append('step/start', { turn, step: 0 })
  if (turn === CONTEXT_TURN) {
    // Process A (a genuine Work member before any Context).
    session.append('tool/call', { turn, step: 0, callId: CONTEXT_TOOL_A, name: 'read', arguments: '{"path":"a.txt"}' })
    session.append('tool/result', {
      turn, step: 0,
      message: {
        id: `${CONTEXT_TOOL_A}-result`, role: 'tool', toolCallId: CONTEXT_TOOL_A,
        content: [{ type: 'text', text: 'work a result' }], source: { kind: 'tool', callId: CONTEXT_TOOL_A },
      },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 0 })
    // A separate later step: the complete catalog replacement is a direct
    // pre-step append (no inbox claim) carried by the established Work.
    session.append('step/start', { turn, step: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: CONTEXT_CATALOG_TEXT }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: CONTEXT_CATALOG_ENTRIES },
    }), { surfaceOp: 'append' })
    // Process B continues the SAME launch Work after the update.
    session.append('tool/call', { turn, step: 1, callId: CONTEXT_TOOL_B, name: 'bash', arguments: '{"command":"work-b"}' })
    session.append('tool/result', {
      turn, step: 1,
      message: {
        id: `${CONTEXT_TOOL_B}-result`, role: 'tool', toolCallId: CONTEXT_TOOL_B,
        content: [{ type: 'text', text: 'work b result' }], source: { kind: 'tool', callId: CONTEXT_TOOL_B },
      },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('assistant/message', {
      turn,
      step: 2,
      message: {
        id: MessageId(`presentation-assistant-${turn}`),
        role: 'assistant',
        content: [{ type: 'text', text: `answer ${turn}` }],
        source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      },
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    return
  }
  if (turn === COMMAND_TURN) {
    // A real Process member BEFORE the command, so the target Work's Activity
    // lifetime is proven: the tool settles first and the command run is its
    // first real following boundary. Log-only (no surface op) so the fixture's
    // 50-message pagination tuning stays untouched — the transcript fold and
    // both official readers consume the same durable events regardless.
    session.append('tool/call', {
      turn,
      step: 0,
      callId: LIFETIME_TOOL_CALL,
      name: 'bash',
      arguments: LIFETIME_TOOL_ARGS,
    })
    session.append('tool/result', {
      turn,
      step: 0,
      message: {
        id: 'presentation-lifetime-result',
        role: 'tool',
        toolCallId: LIFETIME_TOOL_CALL,
        content: [{ type: 'text', text: 'lifetime result' }],
        source: { kind: 'tool', callId: LIFETIME_TOOL_CALL },
      },
    }, { surfaceOp: 'append' })
    // Real official command lifecycle INSIDE one model turn: DSH opens no model
    // turn for a command, so this card is a turn-less control row between the
    // turn's opening prompt and its own final answer. The fixture writes events,
    // never production command execution, and adds no surface message (the
    // 50-message pagination tuning and the boundary turn stay untouched).
    session.append('command/run', {
      commandId: COMMAND_ID,
      name: COMMAND_NAME,
      args: 'switch',
      source: { kind: 'user' },
    })
    session.append('command/done', {
      commandId: COMMAND_ID,
      kind: 'success',
      text: 'model switched',
    })
  }
  if (turn === BOUNDARY_TURN) {
    session.append('deliverables/presented', {
      turn,
      callId: 'presentation-boundary',
      files: [{ path: BOUNDARY_PATH, description: 'draft boundary description' }],
    })
    session.append('deliverables/presented', {
      turn,
      callId: 'presentation-boundary',
      files: [{ path: 'second-boundary.txt', description: 'second boundary file' }],
    })
    session.append('deliverables/presented', {
      turn,
      callId: 'presentation-boundary',
      files: [{ path: BOUNDARY_PATH, description: BOUNDARY_DESCRIPTION }],
    })
  }
  session.append('assistant/message', {
    turn,
    step: 0,
    message: {
      id: MessageId(`presentation-assistant-${turn}`),
      role: 'assistant',
      content: [{ type: 'text', text: `answer ${turn}` }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
  if (turn === BOUNDARY_TURN) {
    session.append('deliverables/presented', {
      turn,
      callId: 'presentation-boundary',
      files: [{ path: 'late-boundary.txt', description: 'must be excluded' }],
    })
  }
  if (turn === NUMERIC_TURN) {
    // A real typed compaction lifecycle INSIDE the open turn: the official
    // numeric owner is this turn. A failed bracket is the simplest valid
    // successful-admission/no-summary lifecycle and never mutates the surface.
    session.append('compaction/start', { compactionId: NUMERIC_COMPACTION_ID, turn })
    session.append('compaction/end', { compactionId: NUMERIC_COMPACTION_ID, turn, error: NUMERIC_COMPACTION_ERROR })
  }
  session.append('step/end', { turn, step: 0 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

async function createHost() {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  // rc.2: the Gateway and the SessionController both inject the official
  // access decider, so the Host mounts it before either is injected.
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionProjectionRegistry)
  provideHostPeripheralServices(ctx)
  await ctx.get('sessionProjections').register(titleProjectionDefinition)
  await ctx.get('sessionProjections').register(agentPresetProjectionDefinition)
  await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'first-search' })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(WorkingDirectory)
  await mountHostConnection(ctx)
  await ctx.plugin(TypertGatewayService, { websocketHeartbeatIntervalMs: 50 })
  // DSH 0.2.2 builds the controller's control/history/state sub-owners in the
  // async `[Service.init]`, so mount the plugin form (which awaits init)
  // instead of constructing the service inside an inject callback.
  await ctx.plugin(SessionController)
  await ctx.plugin({ inject: apiRemotesInject, apply: applyApiRemotes })

  const session = await createLiveSession(ctx, {
    id: SessionId('presentation-session'),
    meta: { cwd: '/tmp/dsh-d1-3-presentation', createdAt: 4_000 },
  })
  withFixtureClock(() => {
    for (let turn = 0; turn < 60; turn += 1) {
      // The extra counted surface message shifts the 50-message initial page so
      // the boundary turn's assistant is within the oldest included turn. The
      // lifetime Work's real tool result (turn 58) is surface-visible and REPLACES
      // the latest turn's extra context row, so the page composition stays tuned.
      appendTurn(session, turn, `prompt ${turn}`, turn === 0)
      if (turn === STANDALONE_AFTER_TURN) {
        // A standalone maintenance transaction BETWEEN two real turns: the
        // official `turn: null` owner must stay independent of both.
        session.append('compaction/start', { compactionId: STANDALONE_COMPACTION_ID, turn: null })
        session.append('compaction/end', {
          compactionId: STANDALONE_COMPACTION_ID,
          turn: null,
          error: STANDALONE_COMPACTION_ERROR,
        })
      }
    }
  })

  const agentFiber = ctx.plugin(() => {})
  const agent = {
    id: session.id,
    session,
    status: 'idle',
    ctx: agentFiber.ctx,
    inbox: { nextTurn: [], nextStep: [] },
  }
  ctx.get('agents').register(agent)
  return { ctx, session, agent }
}

function hostTransport(host) {
  /** The client stream carrier contract passes an optional uplink; the Host
   * wire face always takes one, so an absent uplink is an empty one. */
  async function* emptyUplink() {}
  const connection = host.ctx.get('connection')
  const shared = connection.createSharedFetchHandler('/api')
  // The official Gateway speaks for the Host Connection's own owner Peer on
  // both carrier paths (DSH 0.2.1-rc.2 requires an explicit Peer).
  const peer = connection.browserPeer
  return {
    ownsHost: true,
    fetch(input, init) {
      const request = input instanceof Request
        ? new Request(input, init)
        : new Request(new URL(String(input), 'http://dsh-presentation-parity.local'), init)
      return shared.fetch(request, peer)
    },
    openStream(endpoint, payload, signal, uplink) {
      return (async function* () {
        // Wire face: (endpoint, payload, uplink, peer, signal).
        yield* await host.ctx.get('typertGateway').wireStream.open(endpoint, payload, uplink ?? emptyUplink(), peer, signal)
      })()
    },
  }
}

async function waitFor(description, predicate) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > 5_000) throw new Error(`timed out waiting for ${description}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function main() {
  const loader = installModuleLoader()
  let client
  let host
  let shadow
  try {
    const connectionClient = await loader.importClient('@deepseek-ai/dsh-client-connection/client')
    const gatewayClient = await loader.importClient('@deepseek-ai/dsh-api-gateway/client')
    const sessionClient = await loader.importClient('@deepseek-ai/dsh-api-session-controller/client')
    assert.ok(connectionClient !== undefined, 'official Connection Client did not load')
    assert.ok(gatewayClient !== undefined, 'official API Gateway Client did not load')
    assert.ok(sessionClient !== undefined, 'official Session Controller Client did not load')

    host = await createHost()
    globalThis.__DSH_TRANSPORT__ = hostTransport(host)

    client = new Context()
    await client.plugin(TypertRegistry)
    await mountConnectionClient(client, connectionClient)
    await client.plugin(gatewayClient)
    for (const contribution of [commandsRemote, subagentsRemote, sessionRemote]) {
      await client.remote.$mount(contribution)
    }
    client.provide('fileUpload', { available: false })
    await client.plugin(sessionClient)

    const connection = client.get('connection')
    const sessions = client.get('sessions')
    await waitFor('official Client readiness', () => connection.generation.getSnapshot() !== undefined && sessions.list.getSnapshot().phase === 'ready')
    // alpha2: opening history is an explicit reference acquisition; there is
    // no Client-global selection slot to move.
    sessions.retain(SessionId('presentation-session'), { source: 'tuiMainView' })
    await waitFor('presentation binding', () => {
      const binding = sessions.binding(SessionId('presentation-session'))
      return binding !== undefined && binding.session.getSnapshot().openState === 'open' && binding.eventSource.getSnapshot().entries.length > 0
    })

    const liveAttemptId = 'presentation-smoke-live-attempt'
    const liveTurn = 60
    const liveTime = 1_700_000_000_060
    const liveChunk = { type: 'text-delta', index: 0, text: 'live fixture chunk' }
    const liveInputs = [
      { kind: 'start', sessionId: 'presentation-session', attemptId: liveAttemptId, turn: liveTurn, step: 0 },
      { kind: 'chunk', sessionId: 'presentation-session', attemptId: liveAttemptId, turn: liveTurn, step: 0, time: liveTime, chunk: liveChunk },
    ]
    const emit = host.ctx.emit.bind(host.ctx)
    emit('agent/assistant-stream', {
      agent: host.agent,
      frame: { type: 'start', attemptId: liveAttemptId, revision: 1, turn: liveTurn, step: 0 },
    })
    emit('agent/assistant-stream', {
      agent: host.agent,
      frame: { type: 'chunk', attemptId: liveAttemptId, revision: 2, index: 0, time: liveTime, chunk: liveChunk },
    })
    await waitFor('official Client transient baseline', () => {
      const binding = sessions.binding(SessionId('presentation-session'))
      return binding?.eventSource.getSnapshot().entries.some(entry => entry.type === 'transient') === true
    })

    const direct = new DirectPresentationReader({
      agentFor: id => String(host.agent.id) === id ? host.agent : undefined,
      assistantStreamBaselineFor: () => liveInputs,
    })
    const remote = new RemotePresentationReader(sessions, connection.generation)
    shadow = new RemotePresentationReadShadow(direct, remote, connection.generation)

    const directSnapshot = await direct.read('presentation-session')
    assert.ok(directSnapshot !== undefined)
    const boundaryDelivery = directSnapshot.durableEvents.find(event => {
      const data = event.data
      return event.type === 'deliverables/presented'
        && typeof data === 'object'
        && data !== null
        && data.turn === BOUNDARY_TURN
        && Array.isArray(data.files)
        && data.files.some(file => typeof file === 'object' && file !== null && file.path === BOUNDARY_PATH)
    })
    const boundaryAssistant = directSnapshot.durableEvents.find(event => {
      const data = event.data
      return event.type === 'assistant/message'
        && typeof data === 'object'
        && data !== null
        && data.turn === BOUNDARY_TURN
    })
    assert.ok(boundaryDelivery !== undefined, 'fixture did not retain the boundary delivery declaration')
    assert.ok(boundaryAssistant !== undefined, 'fixture did not retain the boundary closing assistant')
    const lifetimeCommandRun = directSnapshot.durableEvents.find(event => event.type === 'command/run'
      && event.data?.commandId === COMMAND_ID)
    const lifetimeToolResult = directSnapshot.durableEvents.find(event => event.type === 'tool/result'
      && event.data?.message?.toolCallId === LIFETIME_TOOL_CALL)
    const lifetimeClosingAssistant = directSnapshot.durableEvents.find(event => event.type === 'assistant/message'
      && event.data?.turn === COMMAND_TURN)
    assert.ok(lifetimeCommandRun !== undefined, 'fixture did not retain the lifetime command run')
    assert.ok(lifetimeToolResult !== undefined, 'fixture did not retain the lifetime tool result')
    assert.ok(lifetimeClosingAssistant !== undefined, 'fixture did not retain the later assistant boundary')
    // STRICT seed ordering is part of the proof: if the whole turn shared one
    // millisecond, a command-free fold could still land on the same time and the
    // absolute assertion below would be vacuous.
    assert.ok(lifetimeToolResult.time < lifetimeCommandRun.time,
      'fixture ordering: the member settles STRICTLY before the real command boundary')
    assert.ok(lifetimeCommandRun.time < lifetimeClosingAssistant.time,
      'fixture ordering: a later boundary follows STRICTLY after the real command point')
    const standaloneCompactionEnd = directSnapshot.durableEvents.find(event => event.type === 'compaction/end'
      && event.data?.compactionId === STANDALONE_COMPACTION_ID)
    assert.ok(standaloneCompactionEnd !== undefined, 'fixture did not retain the standalone compaction bracket')

    const initialBinding = sessions.binding(SessionId('presentation-session'))
    assert.ok(initialBinding !== undefined)
    const rawInitialWindow = initialBinding.eventSource.getSnapshot()
    const rawInitialDurableEvents = rawInitialWindow.entries.flatMap(entry => entry.type === 'event' ? [entry.event] : [])
    const rawInitialFirstSeq = rawInitialDurableEvents[0]?.seq
    const rawInitialLastSeq = rawInitialDurableEvents.at(-1)?.seq
    assert.ok(rawInitialFirstSeq !== undefined, 'initial raw Remote page has no durable events')
    assert.ok(rawInitialLastSeq !== undefined, 'initial raw Remote page has no durable tail')
    assert.equal(rawInitialWindow.hasMore, true, 'fixture did not produce a paged Client tail')
    const rawHasClosingAssistant = rawInitialDurableEvents.some(event => event.seq === boundaryAssistant.seq)
    const rawHasPreClosingDelivery = rawInitialDurableEvents.some(event => event.seq === boundaryDelivery.seq)
    // rc.1 turn-aligned opening windows: the Client's follow snapshot cuts
    // at a turn boundary, so including the boundary assistant necessarily
    // includes its WHOLE leading turn — the 0.1.6-era mid-turn cut (delivery
    // excluded while the assistant stayed in) is gone upstream.
    assert.equal(rawHasClosingAssistant, true, 'raw initial page did not include the boundary assistant')
    assert.equal(rawHasPreClosingDelivery, true, 'raw initial page dropped the boundary turn\x27s own delivery declaration')
    const rawLeadingIsTurnStart = rawInitialDurableEvents[0]?.type === 'turn/start'
    assert.equal(rawLeadingIsTurnStart, true, 'rc.1 opening window must be turn-aligned')
    const completeLeadingTurn = rawLeadingIsTurnStart && rawHasClosingAssistant && rawHasPreClosingDelivery
    assert.equal(completeLeadingTurn, true, 'fixture did not reproduce a complete leading turn')

    let remoteSnapshot = await remote.read('presentation-session')
    assert.ok(remoteSnapshot !== undefined)
    assert.equal(remoteSnapshot.liveInputs.length, 2, 'fixture did not retain the live transient baseline')
    const remoteHasClosingAssistant = remoteSnapshot.durableEvents.some(event => event.seq === boundaryAssistant.seq)
    const remoteHasPreClosingDelivery = remoteSnapshot.durableEvents.some(event => event.seq === boundaryDelivery.seq)
    // The official leading-turn completeness gap CLOSED with the rc.1
    // turn-aligned opening window: the reader's initial page now carries the
    // whole leading turn (delivery declaration included) with no prefetching.
    assert.equal(remoteHasClosingAssistant, true, 'Remote reader lost the boundary assistant')
    assert.equal(remoteHasPreClosingDelivery, true, 'Remote reader dropped the boundary turn\x27s own delivery declaration')
    const readerInitialFirstSeq = remoteSnapshot.durableEvents[0]?.seq
    const readerInitialLastSeq = remoteSnapshot.durableEvents.at(-1)?.seq
    const presentationSkips = []

    let comparisons = 0
    let deliveredTail
    while (true) {
      const outcome = await shadow.compare({
        sessionId: 'presentation-session',
        projection: { focusMode: true, windowTurns: 20 },
      })
      assert.equal(outcome.status, 'compared')
      assert.equal(outcome.report.comparable, true)
      assert.deepEqual(outcome.report.mismatches, [])
      assert.deepEqual(outcome.report.skipped, [])
      const pageProjection = projectPresentationSnapshot(remoteSnapshot, { focusMode: true, windowTurns: 100 })
      const pageClosing = pageProjection.messages.find(message => message.kind === 'assistant' && message.text === `answer ${BOUNDARY_TURN}`)
      if (pageClosing?.deliverables !== undefined) {
        if (deliveredTail !== undefined) assert.deepEqual(pageClosing.deliverables, deliveredTail)
        deliveredTail = pageClosing.deliverables
      }
      comparisons += 1
      if (!remoteSnapshot.hasMore) break

      const before = remoteSnapshot.durableEvents.map(event => event.seq)
      remoteSnapshot = await remote.loadOlder('presentation-session')
      assert.ok(remoteSnapshot !== undefined)
      const after = remoteSnapshot.durableEvents.map(event => event.seq)
      assert.ok(after.length > before.length, 'loadOlder did not extend the durable window')
      assert.deepEqual(after.slice(-before.length), before, 'older paging changed the retained overlap')
    }

    assert.equal(remoteSnapshot.durableEvents.length, directSnapshot.durableEvents.length)
    assert.equal(remoteSnapshot.hasMore, false)
    assert.ok(comparisons >= 2, `expected explicit loadOlder coverage; comparisons=${comparisons}`)
    const finalProjection = projectPresentationSnapshot(remoteSnapshot, { focusMode: true, windowTurns: 100 })
    const boundaryMessages = finalProjection.messages.filter(message => {
      const value = message
      return value.kind === 'assistant' && value.deliverables?.some(file => file.path === BOUNDARY_PATH)
    })
    assert.equal(boundaryMessages.length, 1, 'boundary delivery did not attach to exactly one closing assistant')
    assert.deepEqual(boundaryMessages[0].deliverables, [
      { path: BOUNDARY_PATH, description: BOUNDARY_DESCRIPTION },
      { path: 'second-boundary.txt', description: 'second boundary file' },
    ])
    assert.equal(finalProjection.messages.some(message => message.kind === 'deliverables'), false)
    // The mid-turn command wakeup: the SAME official durable slice must yield
    // ONE logical-Turn root (never a second Thought for the continued Process
    // run) with the turn-less command visible once at its real position. This
    // is asserted on BOTH reader paths, not merely as equality.
    const focusProjection = projection => projection.focus
    const commandSeqs = []
    for (const [label, snapshot] of [['direct', directSnapshot], ['remote', remoteSnapshot]]) {
      const projection = projectPresentationSnapshot(snapshot, { windowTurns: 100 })
      const blocks = focusProjection(projection)
      const roots = blocks.filter(block => block.kind === 'activity' && block.activity.turn === COMMAND_TURN)
      assert.equal(roots.length, 1, `${label}: the mid-turn command Turn owns one Focus summary`)
      assert.deepEqual(roots[0].actionStats, { total: 1, types: [['bash', 1]] },
        `${label}: the real seeded tool is the ONLY Action — the command never contributes one`)
      const commands = blocks.filter(block => block.kind === 'message'
        && block.message.kind === 'command'
        && block.message.name === COMMAND_NAME)
      assert.equal(commands.length, 1, `${label}: the mid-turn command renders exactly once`)
      const commandIndex = blocks.findIndex(block => block.kind === 'message'
        && block.message.kind === 'command'
        && block.message.name === COMMAND_NAME)
      const rootIndex = blocks.findIndex(block => block.kind === 'activity' && block.activity.turn === COMMAND_TURN)
      assert.ok(commandIndex >= 0 && rootIndex >= 0 && commandIndex < rootIndex,
        `${label}: the bridged command stays visible before the one collapsed summary`)
      const runEvents = snapshot.durableEvents.filter(event => event.type === 'command/run'
        && event.data?.commandId === COMMAND_ID)
      assert.equal(runEvents.length, 1, `${label}: the command identity survived the reader path`)
      assert.ok(snapshot.durableEvents.some(event => event.type === 'command/done'
        && event.data?.commandId === COMMAND_ID && event.data?.kind === 'success'),
        `${label}: the command settlement survived the reader path`)
      commandSeqs.push(runEvents[0].seq)
      // ABSOLUTE lifetime fact (not comparator equality): the seeded Work member
      // settles before the real command run, so the target Activity must freeze
      // at that command run's first-visible time — a shared-but-wrong projector
      // cannot pass this. The lifetime owner is the canonical tool row, matched
      // by its own durable arguments.
      const lifetimeOfTargetWork = projection.lifetimes.find(fact => fact.owner?.kind === 'tool'
        && fact.owner.args === LIFETIME_TOOL_ARGS)
      assert.ok(lifetimeOfTargetWork !== undefined, `${label}: the target Work lifetime is projected`)
      assert.equal(lifetimeOfTargetWork.endedAt, lifetimeCommandRun.time,
        `${label}: the target Work closes at the real command run first-visible time`)
      assert.equal(lifetimeOfTargetWork.open, false, `${label}: the closed target Work is not open`)
      assert.ok(lifetimeOfTargetWork.endedAt >= lifetimeToolResult.time,
        `${label}: the member-end floor never regresses the proven boundary`)
      // Standalone vs numeric compaction admission on the SAME durable slice:
      // the null card owns no semantic turn and stays after its closed turn;
      // the numeric card keeps its real in-turn owner.
      const compactionRows = projection.messages.filter(message => message.kind === 'compaction')
      const standalone = compactionRows.find(message => message.error === STANDALONE_COMPACTION_ERROR)
      assert.ok(standalone !== undefined, `${label}: the standalone compaction card is visible`)
      assert.equal('turn' in standalone, false, `${label}: the standalone card owns no model turn`)
      const standaloneIndex = projection.messages.indexOf(standalone)
      const closingTurnIndex = projection.messages.findIndex(message => message.kind === 'assistant'
        && message.text === `answer ${STANDALONE_AFTER_TURN}`)
      const nextPromptIndex = projection.messages.findIndex(message => message.kind === 'user'
        && message.text === `prompt ${STANDALONE_AFTER_TURN + 1}`)
      assert.ok(closingTurnIndex >= 0 && closingTurnIndex < standaloneIndex && standaloneIndex < nextPromptIndex,
        `${label}: the standalone card keeps its real inter-turn chronology`)
      const numeric = compactionRows.find(message => message.error === NUMERIC_COMPACTION_ERROR)
      assert.ok(numeric !== undefined, `${label}: the numeric compaction card is visible`)
      assert.equal(numeric.turn, NUMERIC_TURN, `${label}: the numeric card keeps its real in-turn owner`)
      // Same-turn delivery split on ONE absolute durable slice: a claimed
      // non-whitelist Notice proves delivery but stays independent; a direct
      // complete catalog replacement is carried by the real established Work.
      const claimedNotice = projection.messages.find(message => message.kind === 'system'
        && message.text === CONTEXT_NOTICE_TEXT)
      const catalogUpdate = projection.messages.find(message => message.kind === 'system'
        && message.text === CONTEXT_CATALOG_TEXT)
      assert.ok(claimedNotice !== undefined && catalogUpdate !== undefined,
        `${label}: both same-turn Context rows survived the reader path`)
      assert.equal(claimedNotice.contextPresentation?.sameTurnNextStep, true,
        `${label}: a real same-turn claim proves delivery even for a non-whitelist producer`)
      assert.equal(claimedNotice.contextPresentation?.completeCatalogUpdate, undefined)
      assert.equal(catalogUpdate.contextPresentation?.completeCatalogUpdate, true,
        `${label}: the complete catalog replacement is one source fact`)
      assert.equal(catalogUpdate.contextPresentation?.sameTurnNextStep, undefined,
        `${label}: the direct pre-step catalog is not an inbox claim`)
      const contextStructure = projectTranscriptStructure(projection.messages)
      const contextSpans = contextStructure.filter(block => block.kind === 'work' && block.span.turn === CONTEXT_TURN)
      assert.equal(contextSpans.length, 1, `${label}: the catalog update does not split the real Work`)
      const contextSpan = contextSpans[0]
      assert.ok(contextSpan !== undefined && contextSpan.kind === 'work')
      assert.ok(contextSpan.span.members.includes(catalogUpdate),
        `${label}: the catalog replacement is carried by the real Work`)
      assert.equal(contextSpan.span.members.includes(claimedNotice), false,
        `${label}: the claimed non-whitelist Notice stays an independent boundary`)
      assert.equal(summarizeWorkSpan(contextSpan.span).actionStats.total, 2,
        `${label}: the catalog adds no Action`)
      const catalogIndex = contextSpan.span.members.indexOf(catalogUpdate)
      const firstToolIndex = contextSpan.span.members.findIndex(member => member.kind === 'tool'
        && member.name === 'read' && member.args.includes('a.txt'))
      const secondToolIndex = contextSpan.span.members.findIndex(member => member.kind === 'tool'
        && member.name === 'bash' && member.args.includes('work-b'))
      assert.ok(firstToolIndex >= 0 && secondToolIndex > firstToolIndex
        && catalogIndex > firstToolIndex && catalogIndex < secondToolIndex,
        `${label}: the carried catalog keeps its raw position between the two real Process rows`)
      const contextRoot = projection.focus.find(block => block.kind === 'activity'
        && block.activity.turn === CONTEXT_TURN)
      assert.ok(contextRoot !== undefined, `${label}: the same-turn Work owns one Focus summary`)
      assert.equal(projection.focus.some(block => block.kind === 'message'
        && block.message.kind === 'system' && block.message.text === CONTEXT_CATALOG_TEXT), false,
        `${label}: collapsed Focus hides the carried catalog`)
      assert.equal(projection.focus.some(block => block.kind === 'message'
        && block.message.kind === 'system' && block.message.text === CONTEXT_NOTICE_TEXT), true,
        `${label}: the claimed non-whitelist Notice stays visible outside the Thought`)
    }
    assert.equal(commandSeqs[0], commandSeqs[1],
      'both readers observe the SAME command lifecycle event')
    console.log(JSON.stringify({
      status: 'passed',
      comparable: true,
      mismatchCount: 0,
      skipped: presentationSkips,
      liveInputs: liveInputs.length,
      pagesCompared: comparisons,
      durableEvents: remoteSnapshot.durableEvents.length,
      deliveryBoundaryChecked: true,
      deliveryBoundaryComplete: remoteHasPreClosingDelivery,
      fullHistoryDeliveryComplete: deliveredTail !== undefined,
      targetTurn: BOUNDARY_TURN,
      deliverySeq: boundaryDelivery.seq,
      closingAssistantSeq: boundaryAssistant.seq,
      remoteInitialFirstSeq: rawInitialFirstSeq,
      remoteInitialLastSeq: rawInitialLastSeq,
      remoteInitialHasMore: rawInitialWindow.hasMore,
      remoteInitialEventTypes: rawInitialDurableEvents.map(event => event.type),
      assistantPresentInInitialPage: rawHasClosingAssistant,
      deliveryPresentInInitialPage: rawHasPreClosingDelivery,
      readerInitialFirstSeq,
      readerInitialLastSeq,
      readerHasClosingAssistant: remoteHasClosingAssistant,
      readerHasPreClosingDelivery: remoteHasPreClosingDelivery,
      completeLeadingTurnReproduced: completeLeadingTurn,
      midTurnCommandTurn: COMMAND_TURN,
      midTurnCommandSeqs: commandSeqs,
      midTurnCommandRoots: 1,
      lifetimeCommandRunTime: lifetimeCommandRun.time,
      lifetimeToolResultTime: lifetimeToolResult.time,
      numericCompactionTurn: NUMERIC_TURN,
      standaloneCompactionEndSeq: standaloneCompactionEnd.seq,
    }))
  } finally {
    shadow?.dispose()
    if (client !== undefined) await client.fiber.dispose()
    if (host !== undefined) await host.ctx.fiber.dispose()
    loader.restore()
  }
}

main().catch(error => {
  console.error(`DSH_REMOTE_PRESENTATION_PARITY_FAILURE: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
