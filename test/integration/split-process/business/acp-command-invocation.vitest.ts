/**
 * Split-process business anchors: the live ACP command surface and the manual
 * compaction ownership.
 *
 * One real packed Host exposes the public stdio bridge as the command consumer
 * and one raw v1 connection for the independent workspace. Real project Skills,
 * the official command runtime, the retained compaction engine, the official
 * inbox, the official requested cancellation and the native TUI `/compact`
 * wrapper are the only producers; the controlled provider model and the
 * run-owned workspaces are the stand-ins.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type AcpCarrier,
  type QualificationClientHandle,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { SplitAcpViewClient } from '../../../support/split-acp-view-client.ts'
import { makeProjectRoot, waitForFrame } from '../../../support/split-process-skills-ui.ts'
import {
  readKernelProcess,
  sameKernelProcess,
  type KernelProcessIdentity,
} from '../../../../src/runtime/native-process/identity.ts'

type WorkEvent = Record<string, any>

interface AcpFailure {
  readonly code?: number
  readonly data?: Record<string, any>
  readonly message?: string
}

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): WorkEvent[]
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

const SKILL_NAME = 'acp-command-smoke'
const SECOND_SKILL_NAME = 'acp-command-smoke-second'
const DISABLED_SKILL_NAME = 'acp-command-smoke-disabled'
const SCOPE_B_SKILL_NAME = 'acp-command-scope-b'
const SKILL_BODY = '# ACP command smoke Skill'
const SECOND_SKILL_BODY = '# ACP command smoke second Skill'
const DISABLED_SKILL_BODY = '# ACP command smoke disabled Skill'
const SCOPE_B_BODY = '# ACP command scope B Skill'
const HISTORY_PROMPT = 'acp-command history first'

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function eventData(event: SessionEvent | undefined): Record<string, any> {
  return event?.data ?? {}
}

function messageText(message: unknown): string {
  const content = (message as { readonly content?: unknown } | null | undefined)?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: Record<string, any>) => String(part.text))
    .join('')
}

function userText(event: SessionEvent | undefined): string {
  return messageText(eventData(event))
}

async function waitFor<T>(
  label: string,
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 120_000,
): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

async function enableAcp(scene: SplitProcessScene): Promise<QualificationClientHandle> {
  const peer = (await scene.startQualificationClients({ mode: 'peer-acp' }))[0]!
  expect(await scene.acpAccess(peer), 'the runtime ACP listener starts disabled')
    .toMatchObject({ ok: true, status: 'disabled' })
  expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled')
    .toMatchObject({ ok: true, status: 'enabled' })
  return peer
}

async function openRawView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
  capabilities: Record<string, unknown> = {},
): Promise<{
  readonly carrier: AcpCarrier
  readonly view: SplitAcpViewClient
}> {
  const carrier = await scene.openAcpRaw(host)
  const view = new SplitAcpViewClient(carrier, { name: label })
  try {
    await view.initialize(capabilities)
  } catch (error) {
    const cleanup: Error[] = []
    try { await view.close() } catch (failure) { cleanup.push(asError(failure)) }
    try { await carrier.close() } catch (failure) { cleanup.push(asError(failure)) }
    if (cleanup.length > 0) throw new AggregateError([error, ...cleanup], `${label}: ACP initialize and cleanup failed`)
    throw error
  }
  return { carrier, view }
}

async function openStdioView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
  capabilities: Record<string, unknown>,
): Promise<{ readonly carrier: AcpCarrier; readonly view: SplitAcpViewClient }> {
  const carrier = await scene.openAcpStdio(host)
  const view = new SplitAcpViewClient(carrier, { name: label })
  try {
    await view.initialize(capabilities)
  } catch (error) {
    const cleanup: Error[] = []
    try {
      await carrier.endInput()
      await carrier.waitTerminal(60_000)
    } catch (failure) { cleanup.push(asError(failure)) }
    try { await view.close() } catch (failure) { cleanup.push(asError(failure)) }
    try { await carrier.close() } catch (failure) { cleanup.push(asError(failure)) }
    if (cleanup.length > 0) throw new AggregateError([error, ...cleanup], `${label}: ACP initialize and cleanup failed`)
    throw error
  }
  return { carrier, view }
}

async function expectAcpFailure(
  request: Promise<unknown>,
  expected: { readonly rpcCode: number; readonly dataCode: string },
  label: string,
): Promise<AcpFailure> {
  try {
    await request
  } catch (error) {
    const failure = error as AcpFailure
    expect(failure.code, `${label}: JSON-RPC numeric code`).toBe(expected.rpcCode)
    expect(failure.data?.code, `${label}: stable data.code`).toBe(expected.dataCode)
    return failure
  }
  throw new Error(`${label}: the request unexpectedly succeeded`)
}

/** The exact old claim must still refuse a fresh attach, in either real fence class. */
async function expectFencedAttach(request: Promise<unknown>, label: string): Promise<AcpFailure> {
  let failure: AcpFailure | undefined
  try {
    await request
  } catch (error) {
    failure = error as AcpFailure
  }
  if (failure === undefined) throw new Error(`${label}: the fresh attach unexpectedly succeeded`)
  expect(failure.code, `${label}: the foreign fence refusal is the invalid-params class`).toBe(-32602)
  expect(failure.data?.code, `${label}: a foreign attach is ALREADY_ATTACHED, not a same-connection busy`).toBe('LOCAL_ACP_VIEW_ALREADY_ATTACHED')
  return failure
}

/** Bounded wait for the real retiring fence to release, then reattach. */
async function resumeUntilAttachable(
  view: SplitAcpViewClient,
  sessionId: string,
  cwd: string,
  label: string,
  timeoutMs = 60_000,
): Promise<Record<string, any>> {
  return await waitFor(label, async () => {
    try {
      return await view.request(acp.methods.agent.session.resume, { sessionId, cwd }) as Record<string, any>
    } catch (error) {
      const code = (error as AcpFailure).data?.code
      if (code === 'LOCAL_ACP_VIEW_ALREADY_ATTACHED' || code === 'LOCAL_ACP_VIEW_BUSY') return undefined
      throw error
    }
  }, value => value !== undefined, timeoutMs) as Record<string, any>
}

async function waitForPromptTurn(
  scene: SplitProcessScene,
  sessionId: string,
  start: number,
  promptText: string,
  label: string,
): Promise<SessionEvent> {
  const user = await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'user/message' && userText(event) === promptText, `${label}: durable user/message`)
  const events = scene.sessionEvents(sessionId) ?? []
  const userIndex = events.findIndex(event => event.type === 'user/message' && eventData(event).id === eventData(user).id)
  const turnStart = events.slice(start, userIndex).findLast(event => event.type === 'turn/start')
  const turn = Number(eventData(turnStart).turn)
  expect(Number.isInteger(turn) && turn > 0, `${label}: the claiming turn is a real identity`).toBe(true)
  return await scene.waitForSessionEvent(sessionId, start,
    event => event.type === 'turn/end' && eventData(event).turn === turn, `${label}: exact turn/end`)
}

function workEvents(host: SplitProcessHostHandle): WorkEvent[] {
  if (typeof host.workloadRoot !== 'string' || host.workloadRoot === '') return []
  return fixtureHelpers.readC1WorkEvents(host.workloadRoot)
}

/** Write one official lifecycle action atomically, then wait for its real fact. */
async function lifecycleAction(
  host: SplitProcessHostHandle,
  action: string,
  fields: Record<string, unknown>,
  expectedKind: string,
  label: string,
  fromIndex = 0,
): Promise<WorkEvent> {
  const root = host.workloadRoot
  if (typeof root !== 'string' || root === '') throw new Error('the command Host exposes no workload root')
  const controlDir = join(root, 'lifecycle-control')
  const actionId = `command-${randomUUID()}`
  const target = join(controlDir, `action-${actionId}-${action}.json`)
  const temporary = `${target}.tmp-${actionId}`
  writeFileSync(temporary, JSON.stringify({ action, ...fields }), { mode: 0o600 })
  renameSync(temporary, target)
  const started = Date.now()
  for (;;) {
    const match = fixtureHelpers.readC1WorkEvents(root).slice(fromIndex).find(event =>
      event.kind === expectedKind
      && (fields.sessionId === undefined || event.sessionId === fields.sessionId)
      && (fields.path === undefined || event.path === fields.path))
    if (match !== undefined) return match
    if (Date.now() - started >= 180_000) throw new Error(`${label}: no matching lifecycle fact within 180000ms`)
    await sleep(25)
  }
}

function readPromptEvidence(host: SplitProcessHostHandle): WorkEvent[] {
  const path = host.promptEvidencePath
  if (typeof path !== 'string' || path === '' || !existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line) as WorkEvent]
    } catch {
      return []
    }
  })
}

function catalogNames(update: Record<string, any> | undefined): string[] {
  return (update?.availableCommands ?? []).map((command: Record<string, any>) => String(command.name))
}

interface CatalogWait {
  readonly update: Record<string, any>
  readonly names: string[]
  readonly count: number
}

/** Wait for one complete catalog replacement after `fromCount`. */
async function waitForCatalog(
  view: SplitAcpViewClient,
  sessionId: string,
  fromCount: number,
  predicate: (names: string[]) => boolean,
  label: string,
): Promise<CatalogWait> {
  const started = Date.now()
  for (;;) {
    const catalogs = view.updates(sessionId)
      .map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'available_commands_update')
    const latest = catalogs.at(-1)
    if (catalogs.length > fromCount && latest !== undefined && predicate(catalogNames(latest))) {
      return { update: latest, names: catalogNames(latest), count: catalogs.length }
    }
    if (Date.now() - started >= 120_000) {
      throw new Error(`${label}: no matching complete catalog; latest=${JSON.stringify(catalogNames(latest))}`)
    }
    await sleep(25)
  }
}

function assertCatalogShape(catalog: Record<string, any>, label: string): void {
  const names = catalogNames(catalog)
  expect(names.every(name => typeof name === 'string' && name !== '' && !name.startsWith('/')),
    `${label}: catalog names carry no slash`).toBe(true)
  expect([...names].sort().join('\u0000'), `${label}: catalog names are stably sorted`).toBe(names.join('\u0000'))
  const serialized = JSON.stringify(catalog.availableCommands)
  for (const marker of [SKILL_BODY, DISABLED_SKILL_BODY, SCOPE_B_BODY, '.agents/skills', 'skill-invocation']) {
    expect(serialized, `${label}: catalog carries no definition body/path/identity (${marker})`).not.toContain(marker)
  }
}

function hostIdentity(status: Record<string, any>): { readonly hostPid: number; readonly instanceId: string; readonly scopeId: string } {
  const localHost = status.localHost
  if (localHost === null || typeof localHost !== 'object') throw new Error('the Host status carries no live localHost identity')
  const hostPid = Number(localHost.hostPid)
  const instanceId = typeof localHost.instanceId === 'string' ? localHost.instanceId : ''
  const scopeId = typeof localHost.scopeId === 'string' ? localHost.scopeId : ''
  if (!Number.isInteger(hostPid) || hostPid <= 0 || instanceId === '' || scopeId === '') {
    throw new Error(`the Host status carries no real identity: ${JSON.stringify(localHost)}`)
  }
  return { hostPid, instanceId, scopeId }
}

interface Tracked<T> {
  readonly pending: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }>
  settled(): boolean
}

function track<T>(promise: Promise<T>): Tracked<T> {
  let settled = false
  const pending = promise.then(
    value => { settled = true; return { ok: true as const, value } },
    error => { settled = true; return { ok: false as const, error } },
  )
  return { pending, settled: () => settled }
}

/** The exact ACP text-block replacement of one durable compaction summary. */
function wireSummaryBlocks(summary: unknown): Array<{ readonly type: 'text'; readonly text: string }> {
  if (!Array.isArray(summary)) throw new Error('the durable compaction summary is not a block array')
  return summary
    .filter((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
    .map((block: Record<string, any>) => ({ type: 'text' as const, text: String(block.text) }))
}

function resetHold(root: string): void {
  rmSync(`${root}.entered`, { force: true })
  rmSync(`${root}.release`, { force: true })
  rmSync(`${root}.aborted`, { force: true })
}

function releaseFile(path: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, 'release\n', { mode: 0o600 })
}

function resetTurnHold(root: string): void {
  rmSync(root, { force: true })
  rmSync(`${root}.entered`, { force: true })
  rmSync(`${root}.release`, { force: true })
}

function armTurnHold(root: string, sessionIds: readonly string[]): void {
  resetTurnHold(root)
  for (const sessionId of sessionIds) {
    rmSync(`${root}.entered.${sessionId}`, { force: true })
    rmSync(`${root}.release.${sessionId}`, { force: true })
  }
  writeFileSync(root, `${sessionIds.join('\n')}\n`, { mode: 0o600 })
}

function commandRuns(events: readonly SessionEvent[], name: string): SessionEvent[] {
  return events.filter(event => event.type === 'command/run' && eventData(event).name === name)
}

/** Wait for one real fixture proof after this case's own starting offset. */
async function waitForWorkEvent(
  host: SplitProcessHostHandle,
  predicate: (event: WorkEvent) => boolean,
  label: string,
  timeoutMs = 180_000,
): Promise<WorkEvent> {
  const root = host.workloadRoot
  if (typeof root !== 'string' || root === '') throw new Error('the command Host exposes no workload root')
  return await fixtureHelpers.waitForC1WorkEvent(root, predicate, label, timeoutMs)
}

test('the live command catalog routes feedback, native Skills and workspace scope through the official services', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  let main: SplitAcpViewClient | undefined
  let stdio: AcpCarrier | undefined
  let raw: SplitAcpViewClient | undefined
  let rawCarrier: AcpCarrier | undefined
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  try {
    host = await scene.startHost({ scenario: 'acp-command' })
    const hostHandle = host
    expect(hostHandle.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    expect(hostHandle.scopedMcpServerPath, 'the command Host exposes the real scoped MCP fixture').toBeTypeOf('string')
    const identityBefore = hostIdentity(await scene.hostStatus(hostHandle))

    const workspaceA = makeProjectRoot(join(scene.workDir, 'command-catalog-workspace-a'))
    const workspaceB = makeProjectRoot(join(scene.workDir, 'command-catalog-workspace-b'))
    const skillDir = join(workspaceA, '.agents', 'skills', SKILL_NAME)
    mkdirSync(skillDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(skillDir, 'SKILL.md'), [
      '---',
      `name: ${SKILL_NAME}`,
      'description: A real project Skill for ACP command qualification.',
      'disable-model-invocation: true',
      'user-invocable: true',
      '---',
      '',
      SKILL_BODY,
      '',
    ].join('\n'), { mode: 0o600 })
    const secondSkillDir = join(workspaceA, '.agents', 'skills', SECOND_SKILL_NAME)
    mkdirSync(secondSkillDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(secondSkillDir, 'SKILL.md'), [
      '---',
      `name: ${SECOND_SKILL_NAME}`,
      'description: A second real human-invocable project Skill.',
      'user-invocable: true',
      '---',
      '',
      SECOND_SKILL_BODY,
      '',
    ].join('\n'), { mode: 0o600 })
    const disabledSkillDir = join(workspaceA, '.agents', 'skills', DISABLED_SKILL_NAME)
    mkdirSync(disabledSkillDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(disabledSkillDir, 'SKILL.md'), [
      '---',
      `name: ${DISABLED_SKILL_NAME}`,
      'description: A real Skill that forbids human invocation.',
      'user-invocable: false',
      '---',
      '',
      DISABLED_SKILL_BODY,
      '',
    ].join('\n'), { mode: 0o600 })
    const scopeBDir = join(workspaceB, '.agents', 'skills', SCOPE_B_SKILL_NAME)
    mkdirSync(scopeBDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(scopeBDir, 'SKILL.md'), [
      '---',
      `name: ${SCOPE_B_SKILL_NAME}`,
      'description: A real project Skill owned by the second workspace.',
      'user-invocable: true',
      '---',
      '',
      SCOPE_B_BODY,
      '',
    ].join('\n'), { mode: 0o600 })

    peer = await enableAcp(scene)
    const stdout = await openStdioView(scene, host, 'command-catalog-command-stdio', { session: { compaction: {} } })
    main = stdout.view
    stdio = stdout.carrier
    const rawOpened = await openRawView(scene, host, 'command-catalog-command-raw')
    raw = rawOpened.view
    rawCarrier = rawOpened.carrier

    const sessionA = String((await main.request(acp.methods.agent.session.new, {
      cwd: workspaceA,
      mcpServers: [],
    })).sessionId)
    expect(sessionA.length, 'the public stdio command consumer creates the real root A').toBeGreaterThan(0)
    await scene.waitForHostSessionHeader(sessionA, 'the command Session header')
    const sessionB = String((await raw.request(acp.methods.agent.session.new, {
      cwd: workspaceB,
      mcpServers: [],
    })).sessionId)
    expect(sessionB.length, 'the independent workspace B creates its own root').toBeGreaterThan(0)
    const sessionAControl = String((await raw.request(acp.methods.agent.session.new, {
      cwd: workspaceA,
      mcpServers: [],
    })).sessionId)
    expect(sessionAControl.length, 'the independent A control root is real').toBeGreaterThan(0)

    // ── The complete live catalog from the real registry + Skill snapshot.
    const initialA = await waitForCatalog(main, sessionA, 0,
      names => names.includes('feedback') && names.includes('compact')
        && names.includes(SKILL_NAME) && names.includes(SECOND_SKILL_NAME),
      'the complete catalog containing both real project Skills')
    assertCatalogShape(initialA.update, 'initial catalog')
    expect(initialA.names).toContain('feedback')
    expect(initialA.names).toContain('compact')
    expect(initialA.names).toContain(SECOND_SKILL_NAME)
    expect(initialA.names).not.toContain(DISABLED_SKILL_NAME)
    expect(initialA.names).not.toContain(SCOPE_B_SKILL_NAME)
    let aCatalogCount = initialA.count
    const initialB = await waitForCatalog(raw, sessionB, 0,
      names => names.includes(SCOPE_B_SKILL_NAME) && names.includes('feedback') && names.includes('compact'),
      'the independent workspace B catalog')
    expect(initialB.names).not.toContain(SKILL_NAME)
    expect(initialB.names).not.toContain(SECOND_SKILL_NAME)
    expect(initialB.names).not.toContain(DISABLED_SKILL_NAME)
    const initialControl = await waitForCatalog(raw, sessionAControl, 0,
      names => names.includes(SKILL_NAME) && names.includes(SECOND_SKILL_NAME),
      'the independent A control catalog')
    expect(initialControl.names).not.toContain(SCOPE_B_SKILL_NAME)

    // ── /feedback runs once through the official command runtime with the real
    //    durable run/done pair and the official feedback sink.
    const evidenceBeforeFeedback = readPromptEvidence(host).length
    const feedbackText = `acp command smoke feedback ${randomUUID().slice(0, 8)}`
    const feedbackEventsBefore = scene.sessionEvents(sessionA)?.length ?? 0
    const feedback = await main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `/feedback ${feedbackText}` }],
    })
    expect(feedback.stopReason, '/feedback answers a real end_turn').toBe('end_turn')
    const feedbackEvents = await waitFor('/feedback durable facts', () => {
      const events = (scene.sessionEvents(sessionA) ?? []).slice(feedbackEventsBefore)
      const record = events.find(event => event.type === 'feedback/record' && eventData(event).text === feedbackText)
      return record === undefined ? undefined : events
    }, events => events !== undefined, 120_000)
    const runs = feedbackEvents?.filter(event => event.type === 'command/run'
      && eventData(event).name === 'feedback') ?? []
    expect(runs, '/feedback owns exactly one command/run').toHaveLength(1)
    const feedbackCommandId = String(eventData(runs[0]).commandId ?? '')
    expect(feedbackCommandId.length, 'the command run carries a real commandId').toBeGreaterThan(0)
    const feedbackDone = feedbackEvents?.filter(event => event.type === 'command/done'
      && eventData(event).kind === 'success' && eventData(event).commandId === feedbackCommandId) ?? []
    expect(feedbackDone, '/feedback owns exactly one successful paired command/done').toHaveLength(1)
    expect(feedbackEvents?.some(event => event.type === 'turn/start' || event.type === 'user/message'),
      '/feedback performs no model turn or user prompt').toBe(false)
    expect(readPromptEvidence(host).length, '/feedback reaches no model provider request').toBe(evidenceBeforeFeedback)
    const feedbackResultText = main.updates(sessionA)
      .filter(entry => entry.update.sessionUpdate === 'agent_message_chunk')
      .map(entry => String(entry.update.content?.text ?? ''))
      .join('')
    expect(feedbackResultText, 'the official feedback result reaches the ACP consumer').toContain('Feedback')
    await lifecycleAction(host, 'flush-now', { sessionId: sessionA }, 'lifecycle-flush-complete',
      'the official Session flush before the feedback readback')
    const feedbackQuery = await lifecycleAction(host, 'cold-read', { sessionId: sessionA }, 'lifecycle-cold-read',
      'the official Session Query feedback readback')
    const queryEvents: WorkEvent[] = Array.isArray(feedbackQuery.events) ? feedbackQuery.events : []
    expect(queryEvents.some(event => event.type === 'feedback/record' && event.feedbackText === feedbackText),
      'the official Query exposes the exact feedback record').toBe(true)
    expect(queryEvents.some(event => event.type === 'command/run' && event.commandId === feedbackCommandId)
      && queryEvents.some(event => event.type === 'command/done' && event.commandId === feedbackCommandId),
    'the official Query pairs the feedback command run/done').toBe(true)

    // A blank /feedback is the official handler refusal with no feedback write.
    const blankBefore = scene.sessionEvents(sessionA)?.length ?? 0
    const blank = await expectAcpFailure(
      main.request(acp.methods.agent.session.prompt, {
        sessionId: sessionA,
        prompt: [{ type: 'text', text: '/feedback' }],
      }),
      { rpcCode: -32603, dataCode: 'LOCAL_ACP_COMMAND_FAILED' },
      'blank /feedback',
    )
    expect(blank.data?.text ?? blank.message, 'blank /feedback keeps the handler refusal').toBeTruthy()
    expect((scene.sessionEvents(sessionA) ?? []).slice(blankBefore)
      .some(event => event.type === 'feedback/record'), 'blank /feedback writes no feedback record').toBe(false)

    // ── A human-only Skill takes the ordinary native prompt path.
    const skillEvidenceStart = readPromptEvidence(host).length
    const skillTurnBefore = scene.sessionEvents(sessionA)?.length ?? 0
    const skillPrompt = await main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: `/${SKILL_NAME}` }],
    })
    expect(skillPrompt.stopReason, 'the native Skill prompt answers end_turn').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, skillTurnBefore, `/${SKILL_NAME}`, 'the native Skill turn')
    const skillEvents = (scene.sessionEvents(sessionA) ?? []).slice(skillTurnBefore)
    expect(skillEvents.some(event => event.type === 'user/message'
      && eventData(event).source?.kind === 'skill-invocation'
      && eventData(event).source?.name === SKILL_NAME),
    'the official pre-step injects the named Skill invocation').toBe(true)
    expect(skillEvents.some(event => event.type === 'command/run' && eventData(event).name === SKILL_NAME),
      'the native Skill is never a Host command route').toBe(false)
    await waitFor('the real provider receives the Skill body',
      () => readPromptEvidence(hostHandle).slice(skillEvidenceStart).some(record =>
        Array.isArray(record.userTexts) && record.userTexts.some((entry: unknown) =>
          typeof entry === 'string' && entry.includes(SKILL_BODY))
        && Array.isArray(record.userMessageSources) && record.userMessageSources.includes('skill-invocation')),
      found => found)
    expect(initialA.names.includes(SECOND_SKILL_NAME), 'the second human Skill row stayed advertised').toBe(true)

    // A user-invocable=false Skill stays ordinary prompt text.
    const disabledEvidenceStart = readPromptEvidence(host).length
    const disabledPromptText = `/${DISABLED_SKILL_NAME}`
    const disabledBefore = scene.sessionEvents(sessionA)?.length ?? 0
    const disabled = await main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: disabledPromptText }],
    })
    expect(disabled.stopReason, 'the disabled Skill name remains an ordinary prompt').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, disabledBefore, disabledPromptText, 'the disabled-name turn')
    expect((scene.sessionEvents(sessionA) ?? []).slice(disabledBefore)
      .some(event => event.type === 'user/message' && eventData(event).source?.kind === 'skill-invocation'),
    'a non-invocable Skill is never injected').toBe(false)
    const disabledRecords = readPromptEvidence(host).slice(disabledEvidenceStart)
    expect(disabledRecords.some(record => Array.isArray(record.userTexts)
      && record.userTexts.some((entry: unknown) => typeof entry === 'string' && entry.includes(disabledPromptText))),
    'the ordinary disabled-name prompt reaches the provider').toBe(true)
    expect(disabledRecords.some(record => Array.isArray(record.userTexts)
      && record.userTexts.some((entry: unknown) => typeof entry === 'string'
        && entry.includes(DISABLED_SKILL_BODY))), 'the disabled Skill body never enters the provider').toBe(false)

    // ── The official working-directory change re-scopes only the exact root.
    const scopeB = realpathSync(workspaceB)
    const scopeA = realpathSync(workspaceA)
    const changeMark = scene.sessionEvents(sessionA)?.length ?? 0
    const changeActionStart = workEvents(host).length
    const changed = await lifecycleAction(host, 'set-working-directory',
      { sessionId: sessionA, path: scopeB }, 'lifecycle-working-directory-set',
      'the official Session working-directory change', changeActionStart)
    expect(changed.sessionId).toBe(sessionA)
    const changeEvent = await scene.waitForSessionEvent(sessionA, changeMark,
      event => event.type === 'working-directory/change' && eventData(event).cwd === scopeB,
      'the durable working-directory/change')
    expect(eventData(changeEvent).cwd, 'the change names the canonical B workspace').toBe(scopeB)
    const scopedB = await waitForCatalog(main, sessionA, aCatalogCount,
      names => names.includes(SCOPE_B_SKILL_NAME) && !names.includes(SKILL_NAME)
        && !names.includes(SECOND_SKILL_NAME) && names.includes('feedback') && names.includes('compact'),
      'the complete catalog of the B workspace')
    aCatalogCount = scopedB.count
    expect(scopedB.names).not.toContain(DISABLED_SKILL_NAME)
    expect((scene.sessionEvents(sessionAControl) ?? [])
      .some(event => event.type === 'working-directory/change'),
    'changing A never changes the independent control root').toBe(false)
    expect(catalogNames(raw.updates(sessionAControl)
      .filter(entry => entry.update.sessionUpdate === 'available_commands_update').at(-1)?.update),
    'the independent control keeps its A catalog').toEqual(initialControl.names)

    const restoreMark = scene.sessionEvents(sessionA)?.length ?? 0
    const restoreActionStart = workEvents(host).length
    await lifecycleAction(host, 'set-working-directory',
      { sessionId: sessionA, path: scopeA }, 'lifecycle-working-directory-set',
      'the official restore of the original working directory', restoreActionStart)
    await scene.waitForSessionEvent(sessionA, restoreMark,
      event => event.type === 'working-directory/change' && eventData(event).cwd === scopeA,
      'the restored working-directory/change')
    const restored = await waitForCatalog(main, sessionA, aCatalogCount,
      names => names.includes(SKILL_NAME) && names.includes(SECOND_SKILL_NAME)
        && !names.includes(SCOPE_B_SKILL_NAME) && names.includes('feedback') && names.includes('compact'),
      'the complete restored A catalog')
    aCatalogCount = restored.count

    // ── A same-name Host command shadows the Skill row and is classified;
    //    unregister restores it. Deleting the real Skill retires the row.
    const shadowBefore = scene.sessionEvents(sessionA)?.length ?? 0
    await lifecycleAction(host, 'register-test-command',
      { sessionId: sessionA, name: SKILL_NAME }, 'lifecycle-command-registered',
      'the same-name Host command registration')
    const shadowed = await waitForCatalog(main, sessionA, aCatalogCount,
      names => !names.includes(SKILL_NAME) && names.includes(SECOND_SKILL_NAME)
        && names.includes('feedback') && names.includes('compact'),
      'the complete catalog after the same-name Host command')
    aCatalogCount = shadowed.count
    await expectAcpFailure(
      main.request(acp.methods.agent.session.prompt, {
        sessionId: sessionA,
        prompt: [{ type: 'text', text: `/${SKILL_NAME}` }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_COMMAND_UNSUPPORTED' },
      'the shadowed Skill slash',
    )
    const shadowEvents = (scene.sessionEvents(sessionA) ?? []).slice(shadowBefore)
    expect(shadowEvents.some(event => event.type === 'command/run' || event.type === 'user/message'),
      'the unsupported Host command creates no command or model admission').toBe(false)
    expect(workEvents(host).some(event => event.kind === 'lifecycle-command-handler' && event.name === SKILL_NAME),
      'the same-name Host handler never runs').toBe(false)

    await lifecycleAction(host, 'unregister-test-command',
      { sessionId: sessionA, name: SKILL_NAME }, 'lifecycle-command-unregistered',
      'the same-name Host command unregistration')
    const restoredSkill = await waitForCatalog(main, sessionA, aCatalogCount,
      names => names.includes(SKILL_NAME) && names.includes(SECOND_SKILL_NAME),
      'the complete catalog restoring the real Skill')
    aCatalogCount = restoredSkill.count

    rmSync(skillDir, { recursive: true, force: true })
    const removedCatalog = await waitForCatalog(main, sessionA, aCatalogCount,
      names => !names.includes(SKILL_NAME) && names.includes(SECOND_SKILL_NAME)
        && names.includes('feedback') && names.includes('compact'),
      'the complete replacement after the real Skill removal')
    aCatalogCount = removedCatalog.count
    assertCatalogShape(removedCatalog.update, 'removed-skill catalog')
    const removedPromptText = `/${SKILL_NAME} after the real removal`
    const removedEvidenceStart = readPromptEvidence(host).length
    const removedBefore = scene.sessionEvents(sessionA)?.length ?? 0
    const removed = await main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: removedPromptText }],
    })
    expect(removed.stopReason, 'a stale formerly advertised slash is ordinary prose').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, removedBefore, removedPromptText, 'the stale slash turn')
    const removedEvents = (scene.sessionEvents(sessionA) ?? []).slice(removedBefore)
    expect(removedEvents.some(event => event.type === 'user/message'
      && eventData(event).source?.kind === 'user' && userText(event) === removedPromptText),
    'the stale name is admitted as the exact ordinary user text').toBe(true)
    expect(removedEvents.some(event => event.type === 'user/message' && eventData(event).source?.kind === 'skill-invocation'),
      'the stale name never executes a Skill injection').toBe(false)
    expect(removedEvents.some(event => event.type === 'command/run'), 'the stale name creates no command lifecycle').toBe(false)
    const removedRecords = readPromptEvidence(host).slice(removedEvidenceStart)
    expect(removedRecords.some(record => Array.isArray(record.userTexts)
      && record.userTexts.some((entry: unknown) => typeof entry === 'string' && entry.includes(removedPromptText))),
    'the ordinary stale-name prompt reaches the provider').toBe(true)

    const invalidBefore = scene.sessionEvents(sessionA)?.length ?? 0
    await expectAcpFailure(
      main.request(acp.methods.agent.session.prompt, {
        sessionId: sessionA,
        prompt: [{ type: 'text', text: '/compact extra' }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_COMMAND_INVALID_INPUT' },
      'invalid /compact arguments',
    )
    const invalidEvents = (scene.sessionEvents(sessionA) ?? []).slice(invalidBefore)
    expect(invalidEvents.some(event => event.type === 'compaction/start' || event.type === 'user/message'),
      'invalid /compact arguments cause no compaction bracket or Host write').toBe(false)
    expect(await scene.acpAccess(peer), 'the runtime listener stays enabled').toMatchObject({ ok: true, status: 'enabled' })

    // ── Normal cleanup: every Session detaches, the public stdio bridge exits
    //    with complete valid wire bytes and a clean code.
    expect(await main.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'the main A Session detaches').toEqual({})
    expect(await raw.request(acp.methods.agent.session.close, { sessionId: sessionB }),
      'the independent B Session detaches').toEqual({})
    expect(await raw.request(acp.methods.agent.session.close, { sessionId: sessionAControl }),
      'the independent A control detaches').toEqual({})
    await raw.close()
    await rawCarrier.close()
    raw = undefined
    rawCarrier = undefined
    // The SDK's single reader stays live while the child drains to EOF; the
    // public bridge owns its own natural exit.
    await stdio.endInput()
    const terminal = await stdio.waitTerminal(180_000)
    expect(terminal.kind, 'the public stdio bridge reaches its real exit').toBe('exit')
    expect(terminal.code, 'the public stdio bridge exits 0').toBe(0)
    expect(terminal.signal, 'the public stdio bridge exits without a signal').toBeNull()
    expect(terminal.facts?.wire.complete, 'the public stdio stdout is complete NDJSON').toBe(true)
    expect(terminal.facts?.wire.valid, 'the public stdio stdout is valid JSON-RPC').toBe(true)
    expect(terminal.facts?.wire.frames, 'the public stdio stdout carries real ACP frames').toBeGreaterThan(0)
    await main.close()
    await stdio.close()
    main = undefined
    stdio = undefined
    expect(hostIdentity(await scene.hostStatus(host)), 'the same Host identity served every command').toEqual(identityBefore)
  } catch (error) {
    primaryError = error
  } finally {
    try {
      if (stdio !== undefined) {
        await stdio.endInput()
        await stdio.waitTerminal(120_000)
      }
    } catch (error) { cleanupErrors.push(asError(error)) }
    try { await main?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await raw?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    for (const carrier of [stdio, rawCarrier]) {
      if (carrier === undefined) continue
      try { await carrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await scene.dispose() } catch (error) { cleanupErrors.push(asError(error)) }
  }
  if (cleanupErrors.length === 0) {
    if (primaryError !== undefined) throw primaryError
    return
  }
  throw new AggregateError(
    primaryError === undefined ? cleanupErrors : [primaryError, ...cleanupErrors],
    primaryError === undefined ? 'ACP command catalog case cleanup failed' : 'ACP command catalog case and cleanup failed',
  )
})

test('a manual compaction commits through the official engine and cancels only its own operation', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  let main: SplitAcpViewClient | undefined
  let stdio: AcpCarrier | undefined
  let bView: SplitAcpViewClient | undefined
  let bCarrier: AcpCarrier | undefined
  let tui: SplitProcessClient | undefined
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  const owned: Tracked<Record<string, any>>[] = []
  try {
    host = await scene.startHost({ scenario: 'acp-command' })
    expect(host.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    expect(host.workloadRoot, 'the command Host exposes its workload root').toBeTypeOf('string')
    const compactionHold = join(host.workloadRoot!, 'acp-command-compaction-hold')
    const turnHold = join(host.workloadRoot!, 'acp-command-turn-hold')
    resetHold(compactionHold)
    resetTurnHold(turnHold)

    const workspaceA = makeProjectRoot(join(scene.workDir, 'compaction-case-workspace-a'))
    const workspaceB = makeProjectRoot(join(scene.workDir, 'compaction-case-workspace-b'))
    peer = await enableAcp(scene)
    const opened = await openStdioView(scene, host, 'compaction-case-compaction', { session: { compaction: {} } })
    stdio = opened.carrier
    main = opened.view
    const bOpened = await openRawView(scene, host, 'compaction-case-b', {})
    bView = bOpened.view
    bCarrier = bOpened.carrier

    const sessionA = String((await main.request(acp.methods.agent.session.new, {
      cwd: workspaceA,
      mcpServers: [],
    })).sessionId)
    expect(sessionA.length, 'A is a real root Session').toBeGreaterThan(0)
    const sessionB = String((await bView.request(acp.methods.agent.session.new, {
      cwd: workspaceB,
      mcpServers: [],
    })).sessionId)
    expect(sessionB).not.toBe(sessionA)
    const seed = await main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: HISTORY_PROMPT }],
    })
    expect(seed.stopReason, 'the long-context seed completes').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, 0, HISTORY_PROMPT, 'A seed turn')

    const q2TuiHome = join(scene.workDir, 'compaction-case-tui-home')
    mkdirSync(q2TuiHome, { recursive: true, mode: 0o700 })
    tui = await scene.startClient({
      label: 'compaction-case-shared-tui',
      home: q2TuiHome,
      cwd: workspaceA,
      sessionId: sessionA,
    })
    await tui.waitForSurfaceStatus(record => record.sessionOpen === true
      && record.openSessionId === sessionA && record.surfaceMounted === true
      && record.transport === 'connected', 'the shared TUI mounted the exact A Session')
    await waitForFrame(tui, frame => frame.includes('❯'), 'the shared TUI composer')

    // ── A real successful manual compaction through the retained official
    //    engine: no command wrapper, one clean bracket, one TUI card.
    const firstMark = scene.sessionEvents(sessionA)?.length ?? 0
    const firstFrameCut = main.updates(sessionA).length
    resetHold(compactionHold)
    const first = track(main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: '/compact' }],
    }))
    owned.push(first)
    await waitFor('the real summarizer entered', () => existsSync(`${compactionHold}.entered`), entered => entered)
    expect(first.settled(), 'the command is unsettled while the official summarizer is held').toBe(false)
    releaseFile(`${compactionHold}.release`)
    const firstOutcome = await first.pending
    if (!firstOutcome.ok) throw firstOutcome.error
    expect(firstOutcome.value.stopReason, 'the manual compaction answers end_turn').toBe('end_turn')
    const firstEvents = (scene.sessionEvents(sessionA) ?? []).slice(firstMark)
    const firstStart = firstEvents.find(event => event.type === 'compaction/start')
    const firstId = String(eventData(firstStart).compactionId ?? '')
    expect(firstId.length, 'the official engine owns a real compaction id').toBeGreaterThan(0)
    expect(eventData(firstStart).turn, 'ACP manual compaction is a turn:null maintenance transaction').toBeNull()
    expect(eventData(firstStart).sourceCommandId, 'ACP never fabricates a sourceCommandId').toBeUndefined()
    expect(firstEvents.filter(event => event.type === 'compaction/start'
      && eventData(event).compactionId === firstId)).toHaveLength(1)
    const firstSummaryEvent = firstEvents.find(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === firstId)
    const firstEndEvent = firstEvents.find(event => event.type === 'compaction/end'
      && eventData(event).compactionId === firstId && eventData(event).error === undefined)
    if (firstSummaryEvent === undefined || firstEndEvent === undefined) {
      throw new Error('the first compaction has no summary or clean end')
    }
    expect(firstEvents.filter(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === firstId)).toHaveLength(1)
    expect(firstEvents.filter(event => event.type === 'compaction/end'
      && eventData(event).compactionId === firstId && eventData(event).error === undefined)).toHaveLength(1)
    const firstCheckpoint = firstEvents.find(event => event.type === 'user/message'
      && eventData(event).source?.kind === 'compact-checkpoint'
      && eventData(event).source?.compactionId === firstId)
    if (firstCheckpoint === undefined) throw new Error('the committed compaction has no replacement checkpoint')
    expect(firstEvents.filter(event => event.type === 'user/message'
      && eventData(event).source?.kind === 'compact-checkpoint'
      && eventData(event).source?.compactionId === firstId)).toHaveLength(1)
    if (firstStart === undefined) throw new Error('the first compaction has no start')
    expect(Number(firstStart.seq) < Number(firstSummaryEvent.seq)
      && Number(firstSummaryEvent.seq) < Number(firstCheckpoint.seq)
      && Number(firstCheckpoint.seq) < Number(firstEndEvent.seq),
    'the real bracket order is start -> summary -> checkpoint -> clean end').toBe(true)
    expect(commandRuns(firstEvents, 'compact'), 'ACP /compact is not the native command wrapper').toHaveLength(0)
    expect(firstEvents.some(event => event.type === 'command/done'),
      'ACP /compact fabricates neither a command run nor a command/done').toBe(false)
    const firstFrames = main.updates(sessionA).slice(firstFrameCut)
      .filter(entry => entry.update.sessionUpdate === 'compaction_update'
        && entry.update.compactionId === firstId)
      .map(entry => entry.update)
    expect(firstFrames.map(frame => frame.status), 'the typed wire delivers start/summary/completed')
      .toEqual(['in_progress', 'in_progress', 'completed'])
    expect(firstFrames[0]?.summary, 'the start carries no summary').toBeUndefined()
    const firstDurableSummary = firstEvents.find(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === firstId)
    if (firstDurableSummary === undefined) throw new Error('the first compaction has no durable summary')
    expect(firstFrames[1]?.summary, 'the summary frame carries the exact canonical replacement')
      .toEqual(wireSummaryBlocks(eventData(firstDurableSummary).summary))
    expect(firstFrames[2]?.error, 'the completed frame carries no error').toBeUndefined()
    const firstReply = main.updates(sessionA).slice(firstFrameCut).map(entry => entry.update)
    const lastCompactionIndex = firstReply.map(update => update.sessionUpdate).lastIndexOf('compaction_update')
    const resultIndex = firstReply.findIndex((update, index) => index > lastCompactionIndex
      && update.sessionUpdate === 'agent_message_chunk' && /Compacted \d+ history items/.test(String(update.content?.text)))
    expect(resultIndex, 'the real result text follows the completed frame').toBeGreaterThan(lastCompactionIndex)
    const cardFrame = await waitForFrame(tui, frame => /Compacted \d+ history item/.test(frame),
      'the shared TUI paints the official compaction card')
    expect((cardFrame.match(/Compacted \d+ history item/g) ?? []).length,
      'the shared TUI paints exactly one compaction card').toBe(1)

    // ── A queued TUI prompt waits behind the held maintenance; ACP cancel
    //    aborts only the exact compaction operation, then the queued prompt is
    //    claimed after the real failed bracket.
    const bTurnCut = scene.sessionEvents(sessionB)?.length ?? 0
    armTurnHold(turnHold, [sessionA, sessionB])
    const bText = `q2 held B ${randomUUID().slice(0, 8)}`
    const bRequest = track(bView.request(acp.methods.agent.session.prompt, {
      sessionId: sessionB,
      prompt: [{ type: 'text', text: bText }],
    }))
    owned.push(bRequest)
    await waitFor('the independent B provider turn entered its hold',
      () => existsSync(`${turnHold}.entered.${sessionB}`), entered => entered)
    expect(bRequest.settled(), 'the independent B turn is still active').toBe(false)

    resetHold(compactionHold)
    const secondMark = scene.sessionEvents(sessionA)?.length ?? 0
    const secondFrameCut = main.updates(sessionA).length
    const queuedText = `q2 queued TUI foreign ${randomUUID().slice(0, 8)}`
    const second = track(main.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: '/compact' }],
    }))
    owned.push(second)
    await waitFor('the second real summarizer entered', () => existsSync(`${compactionHold}.entered`), entered => entered)
    await tui.submit(queuedText)
    const accepted = await scene.waitForSessionEvent(sessionA, secondMark,
      event => event.type === 'agent/inbox/spliced'
        && eventData(event).target === 'next-turn'
        && (eventData(event).inserted ?? []).some((message: Record<string, any>) => messageText(message).includes(queuedText)),
      'the official inbox acceptance of the real TUI prompt')
    const queuedMessage = (eventData(accepted).inserted ?? [])
      .find((message: Record<string, any>) => messageText(message).includes(queuedText))
    expect(typeof queuedMessage?.id === 'string' && queuedMessage.id !== '',
      'the accepted queued message carries a real id').toBe(true)
    expect(Number(eventData(accepted).removedCount ?? 0), 'acceptance is an insertion, not a claim').toBe(0)
    expect(Number.isInteger(eventData(accepted).seq) || Number.isInteger(accepted.seq), 'the acceptance carries a real seq')
      .toBe(true)
    const acceptedSeq = Number(eventData(accepted).seq ?? accepted.seq)
    const whileHeld = (scene.sessionEvents(sessionA) ?? []).slice(secondMark)
    expect(whileHeld.some(event => event.type === 'user/message'
      && eventData(event).id === queuedMessage.id), 'the queued prompt is not claimed while maintenance runs').toBe(false)
    expect(whileHeld.some(event => event.type === 'turn/start'), 'no A Turn starts while maintenance runs').toBe(false)
    expect(existsSync(`${turnHold}.entered.${sessionA}`), 'the queued A provider turn has not entered yet').toBe(false)

    await main.notify(acp.methods.agent.session.cancel, { sessionId: sessionA })
    await waitFor('the real provider abort observed by the summarizer',
      () => existsSync(`${compactionHold}.aborted`), aborted => aborted, 30_000)
    releaseFile(`${compactionHold}.release`)
    const secondOutcome = await second.pending
    expect(secondOutcome.ok, 'the cancelled compaction settles a real request outcome').toBe(true)
    if (!secondOutcome.ok) throw secondOutcome.error
    expect(secondOutcome.value.stopReason, 'the requested cancellation answers cancelled').toBe('cancelled')
    const secondEvents = (scene.sessionEvents(sessionA) ?? []).slice(secondMark)
    const secondStart = secondEvents.find(event => event.type === 'compaction/start')
    const secondId = String(eventData(secondStart).compactionId ?? '')
    expect(secondId.length, 'the cancelled operation owns its own compaction id').toBeGreaterThan(0)
    expect(secondId).not.toBe(firstId)
    const secondEnd = secondEvents.find(event => event.type === 'compaction/end'
      && eventData(event).compactionId === secondId)
    if (secondEnd === undefined) throw new Error('the cancelled operation has no failed end')
    expect(typeof eventData(secondEnd).error, 'the cancelled operation closes its failed bracket').toBe('string')
    expect(secondEvents.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === secondId), 'a precommit cancel commits no summary').toBe(false)
    expect(secondEvents.some(event => event.type === 'user/message'
      && eventData(event).source?.kind === 'compact-checkpoint'
      && eventData(event).source?.compactionId === secondId),
    'a precommit cancel commits no replacement checkpoint').toBe(false)
    const secondReply = main.updates(sessionA).slice(secondFrameCut).map(entry => entry.update)
    const secondFrames = secondReply.filter(update => update.sessionUpdate === 'compaction_update'
      && update.compactionId === secondId)
    expect(secondFrames.map(frame => frame.status), 'the cancelled operation exposes its exact failed wire bracket')
      .toEqual(['in_progress', 'failed'])
    expect(secondFrames[0]?.summary, 'the cancelled start carries no summary').toBeUndefined()
    expect(secondFrames[1]?.summary, 'the cancelled failure carries no summary').toBeUndefined()
    expect(secondFrames[1]?.error, 'the failed frame carries the exact durable end error')
      .toBe(eventData(secondEnd).error)
    expect(secondReply.some(update => update.sessionUpdate === 'agent_message_chunk'
      && /Compacted \d+ history items/.test(String(update.content?.text))),
    'the cancelled operation delivers no success result').toBe(false)

    const acceptedIndex = (scene.sessionEvents(sessionA) ?? []).findIndex(event =>
      event.type === 'agent/inbox/spliced' && eventData(event).target === 'next-turn'
      && (eventData(event).inserted ?? []).some((message: Record<string, any>) => message?.id === queuedMessage.id))
    expect(acceptedIndex, 'the acceptance event has a real array index').toBeGreaterThanOrEqual(secondMark)
    const claimed = await scene.waitForSessionEvent(sessionA, acceptedIndex,
      event => event.type === 'user/message' && eventData(event).id === queuedMessage.id,
      'the queued TUI prompt is claimed after the failed bracket')
    expect(Number(claimed.seq) > Number(secondEnd.seq),
      'the queued claim follows the failed bracket').toBe(true)
    await waitFor('the claimed A provider turn entered its hold',
      () => existsSync(`${turnHold}.entered.${sessionA}`), entered => entered)
    const claimEvents = scene.sessionEvents(sessionA) ?? []
    const claimIndex = claimEvents.findIndex(event => event.type === 'user/message'
      && eventData(event).id === queuedMessage.id && event.seq === claimed.seq)
    expect(claimIndex, 'the claimed message has a real array index').toBeGreaterThanOrEqual(0)
    const claimingTurnStart = claimEvents.slice(0, claimIndex).findLast(event => event.type === 'turn/start')
    expect(Number(claimingTurnStart?.seq) > Number(secondEnd.seq),
      'the queued claim belongs to a turn started after the failed bracket').toBe(true)
    expect((scene.sessionEvents(sessionB) ?? []).slice(bTurnCut).every(event => event.type !== 'turn/end'),
      'B keeps its active turn while A cancels and claims').toBe(true)

    releaseFile(`${turnHold}.release.${sessionA}`)
    const aEnd = await scene.waitForSessionEvent(sessionA, secondMark,
      event => event.type === 'turn/end', 'the queued A turn completes after release')
    expect(eventData(aEnd).reason?.kind, 'the queued A turn completes normally').toBe('completed')
    expect((scene.sessionEvents(sessionB) ?? []).slice(bTurnCut).every(event => event.type !== 'turn/end'),
      'B remains active until its own release').toBe(true)

    releaseFile(`${turnHold}.release.${sessionB}`)
    const bOutcome = await bRequest.pending
    if (!bOutcome.ok) throw bOutcome.error
    expect(bOutcome.value.stopReason, 'the independent B turn answers end_turn').toBe('end_turn')
    const bEnd = await scene.waitForSessionEvent(sessionB, bTurnCut,
      event => event.type === 'turn/end', 'the B turn reaches its real terminal')
    expect(eventData(bEnd).reason?.kind, 'B completes normally').toBe('completed')
    resetTurnHold(turnHold)

    // ── A real foreign TUI turn keeps the Agent busy: ACP /compact must take
    //    the official BUSY refusal and never file a bracket or abort that Turn.
    armTurnHold(turnHold, [sessionA])
    const busyPrompt = 'q2 hold the foreign turn'
    const busyMark = scene.sessionEvents(sessionA)?.length ?? 0
    await tui.submit(busyPrompt)
    await scene.waitForSessionEvent(sessionA, busyMark,
      event => event.type === 'user/message' && userText(event).includes(busyPrompt),
      'the foreign TUI prompt entered the Host')
    await waitFor('the foreign TUI turn entered its provider hold',
      () => existsSync(`${turnHold}.entered.${sessionA}`), entered => entered)
    await expectAcpFailure(
      main.request(acp.methods.agent.session.prompt, {
        sessionId: sessionA,
        prompt: [{ type: 'text', text: '/compact' }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_COMMAND_BUSY' },
      'ACP /compact during a foreign TUI turn',
    )
    const busyEvents = (scene.sessionEvents(sessionA) ?? []).slice(busyMark)
    expect(busyEvents.some(event => event.type === 'compaction/start' || event.type === 'command/run'),
      'the busy refusal creates no compaction bracket or command').toBe(false)
    releaseFile(`${turnHold}.release.${sessionA}`)
    const busyEnd = await scene.waitForSessionEvent(sessionA, busyMark,
      event => event.type === 'turn/end', 'the foreign TUI turn completes')
    expect(eventData(busyEnd).reason?.kind, 'the foreign TUI turn was never aborted').toBe('completed')
    resetTurnHold(turnHold)

    // ── A native TUI /compact remains the real command wrapper and paints its
    //    own additional card; the ACP operation never left a permanent Working.
    const followPrompt = 'q2 follow the ACP compaction with an ordinary TUI prompt'
    const followMark = scene.sessionEvents(sessionA)?.length ?? 0
    await tui.submit(followPrompt)
    await scene.waitForSessionEvent(sessionA, followMark,
      event => event.type === 'user/message' && userText(event).includes(followPrompt),
      'the follow-up ordinary TUI prompt entered the Host')
    await scene.waitForSessionEvent(sessionA, followMark, event => event.type === 'turn/end',
      'the follow-up ordinary TUI prompt completed')
    resetHold(compactionHold)
    writeFileSync(`${compactionHold}.release`, 'release\n', { mode: 0o600 })
    const nativeMark = scene.sessionEvents(sessionA)?.length ?? 0
    await tui.submit('/compact')
    const nativeRun = await scene.waitForSessionEvent(sessionA, nativeMark,
      event => event.type === 'command/run' && eventData(event).name === 'compact',
      'the native TUI /compact command wrapper')
    const nativeCommandId = String(eventData(nativeRun).commandId ?? '')
    expect(nativeCommandId.length, 'the native wrapper owns a real commandId').toBeGreaterThan(0)
    const nativeCompaction = await scene.waitForSessionEvent(sessionA, nativeMark,
      event => event.type === 'compaction/start' && eventData(event).sourceCommandId === nativeCommandId,
      'the native /compact sourceCommandId association')
    expect(String(eventData(nativeCompaction).compactionId ?? '').length,
      'the native compaction has its own real id').toBeGreaterThan(0)
    await scene.waitForSessionEvent(sessionA, nativeMark,
      event => event.type === 'command/done' && eventData(event).commandId === nativeCommandId,
      'the native /compact command/done')
    const nativeFrame = await waitForFrame(tui, frame => (frame.match(/Compacted \d+ history item/g) ?? []).length >= 2,
      'the native TUI /compact paints its own additional card')
    expect((nativeFrame.match(/Compacted \d+ history item/g) ?? []).length,
      'the native command adds a second real card').toBeGreaterThanOrEqual(2)
    expect(nativeFrame.includes('Working'), 'no permanent Working state remains after the native command').toBe(false)
    expect(await main.request(acp.methods.agent.session.close, { sessionId: sessionA }),
      'the shared A Session detaches').toEqual({})
    expect(await bView.request(acp.methods.agent.session.close, { sessionId: sessionB }),
      'the independent B Session detaches').toEqual({})
    expect(await scene.acpAccess(peer), 'the listener stayed enabled').toMatchObject({ ok: true, status: 'enabled' })
    await tui.exitGracefully()
    tui = undefined
    // Keep the SDK reader live until the public child drains to its real EOF.
    await stdio.endInput()
    const terminal = await stdio.waitTerminal(180_000)
    expect(terminal.kind, 'the public stdio carrier reaches its real exit').toBe('exit')
    expect(terminal.code, 'the public stdio carrier exits 0').toBe(0)
    expect(terminal.facts?.wire.complete, 'the public stdio stdout is complete').toBe(true)
    expect(terminal.facts?.wire.valid, 'the public stdio stdout is valid JSON-RPC').toBe(true)
    await main.close()
    await stdio.close()
    main = undefined
    stdio = undefined
  } catch (error) {
    primaryError = error
  } finally {
    // Release every barrier this case owns before joining a tracked request.
    if (typeof host?.workloadRoot === 'string') {
      for (const path of [join(host.workloadRoot, 'acp-command-compaction-hold.release'),
        join(host.workloadRoot, 'acp-command-turn-hold.release')]) {
        try { releaseFile(path) } catch (error) { cleanupErrors.push(asError(error)) }
      }
    }
    for (const tracked of owned) {
      if (tracked.settled()) continue
      try {
        const outcome = await tracked.pending
        if (!outcome.ok) cleanupErrors.push(asError(outcome.error))
      } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await tui?.exitGracefully() } catch (error) { cleanupErrors.push(asError(error)) }
    try {
      if (stdio !== undefined) {
        await stdio.endInput()
        await stdio.waitTerminal(120_000)
      }
    } catch (error) { cleanupErrors.push(asError(error)) }
    try { await bView?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await bCarrier?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await main?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await stdio?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await scene.dispose() } catch (error) { cleanupErrors.push(asError(error)) }
  }
  if (cleanupErrors.length === 0) {
    if (primaryError !== undefined) throw primaryError
    return
  }
  throw new AggregateError(
    primaryError === undefined ? cleanupErrors : [primaryError, ...cleanupErrors],
    primaryError === undefined ? 'ACP manual compaction case cleanup failed' : 'ACP manual compaction case and cleanup failed',
  )
})

test('independent Host failures and partial commits stay classified through a cold Host readback', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  let main: SplitAcpViewClient | undefined
  let carrier: AcpCarrier | undefined
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  const owned: Tracked<Record<string, any>>[] = []
  let flushReleaseHPath: string | undefined
  let flushReleaseRPath: string | undefined
  const extraViews: SplitAcpViewClient[] = []
  const extraCarriers: AcpCarrier[] = []
  const releaseExtra = async (view: SplitAcpViewClient, ownedCarrier: AcpCarrier): Promise<void> => {
    await view.close()
    const viewIndex = extraViews.indexOf(view)
    if (viewIndex >= 0) extraViews.splice(viewIndex, 1)
    await ownedCarrier.close()
    const carrierIndex = extraCarriers.indexOf(ownedCarrier)
    if (carrierIndex >= 0) extraCarriers.splice(carrierIndex, 1)
  }
  try {
    host = await scene.startHost({ scenario: 'acp-command' })
    const hostHandle = host
    expect(hostHandle.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    const workspace = makeProjectRoot(join(scene.workDir, 'failure-classification-workspace'))
    const compactionHold = join(hostHandle.workloadRoot!, 'acp-command-compaction-hold')
    const identityBefore = hostIdentity(await scene.hostStatus(hostHandle))
    peer = await enableAcp(scene)
    const opened = await openRawView(scene, hostHandle, 'failure-classification-failures', { session: { compaction: {} } })
    main = opened.view
    carrier = opened.carrier

    const seedRoot = async (label: string): Promise<string> => {
      const sessionId = String((await main!.request(acp.methods.agent.session.new, {
        cwd: workspace,
        mcpServers: [],
      })).sessionId)
      expect(sessionId.length, `${label}: a real root Session`).toBeGreaterThan(0)
      const seed = await main!.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: HISTORY_PROMPT }],
      })
      expect(seed.stopReason, `${label}: the long-context seed end_turn`).toBe('end_turn')
      await waitForPromptTurn(scene, sessionId, 0, HISTORY_PROMPT, `${label}: seed turn`)
      return sessionId
    }
    const startCompact = async (sessionId: string, label: string): Promise<Tracked<Record<string, any>>> => {
      resetHold(compactionHold)
      const request = track(main!.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: '/compact' }],
      }))
      owned.push(request)
      await waitFor(`${label}: the real summarizer entered`, () => existsSync(`${compactionHold}.entered`), entered => entered)
      expect(request.settled(), `${label}: the command is unsettled while the summarizer is held`).toBe(false)
      return request
    }
    const failureCodeOf = (outcome: { readonly ok: boolean; readonly error?: unknown }): string => {
      expect(outcome.ok, 'the operation settled as a real failure').toBe(false)
      return String((outcome.error as AcpFailure | undefined)?.data?.code ?? '')
    }
    const compactionOf = (sessionId: string, mark: number): {
      readonly events: SessionEvent[]
      readonly starts: SessionEvent[]
      readonly id: string
    } => {
      const events = (scene.sessionEvents(sessionId) ?? []).slice(mark)
      const starts = events.filter(event => event.type === 'compaction/start')
      expect(starts, 'one compaction start is observed').toHaveLength(1)
      const id = String(eventData(starts[0]).compactionId ?? '')
      expect(id.length, 'the operation owns a real compaction id').toBeGreaterThan(0)
      return { events, starts, id }
    }

    // ── Root I: an independent official Agent cancellation is a Host failure,
    //    never the ACP client's own cancelled result.
    const rootI = await seedRoot('root I')
    const markI = scene.sessionEvents(rootI)?.length ?? 0
    const requestI = await startCompact(rootI, 'root I')
    await lifecycleAction(hostHandle, 'cancel', { sessionId: rootI }, 'lifecycle-agent-cancelled',
      'the official independent Agent cancel')
    releaseFile(`${compactionHold}.release`)
    const outcomeI = await requestI.pending
    expect(failureCodeOf(outcomeI), 'an independent Host cancel keeps COMMAND_FAILED').toBe('LOCAL_ACP_COMMAND_FAILED')
    const factsI = compactionOf(rootI, markI)
    expect(factsI.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === factsI.id), 'the independently cancelled operation commits no summary').toBe(false)
    expect(factsI.events.some(event => event.type === 'compaction/end'
      && eventData(event).compactionId === factsI.id && typeof eventData(event).error === 'string'),
    'the independently cancelled operation closes a failed bracket').toBe(true)
    const afterCancel = await main.request(acp.methods.agent.session.prompt, {
      sessionId: rootI,
      prompt: [{ type: 'text', text: 'q3 healthy after independent cancel' }],
    })
    expect(afterCancel.stopReason, 'the same Agent still serves a real next prompt').toBe('end_turn')
    await waitForPromptTurn(scene, rootI, 0, 'q3 healthy after independent cancel', 'root I recovery turn')

    // ── Root D: the real Agent Fiber disposal is a Host-side failure class
    //    with no fabricated summary and a healthy sibling.
    const rootD = await seedRoot('root D')
    const markD = scene.sessionEvents(rootD)?.length ?? 0
    const requestD = await startCompact(rootD, 'root D')
    await lifecycleAction(hostHandle, 'dispose', { sessionId: rootD }, 'lifecycle-agent-disposed',
      'the official Agent Fiber disposal')
    releaseFile(`${compactionHold}.release`)
    const outcomeD = await requestD.pending
    const codeD = failureCodeOf(outcomeD)
    expect(codeD, 'an actual Fiber disposal is never the ACP cancellation').not.toBe('cancelled')
    expect(['LOCAL_ACP_COMMAND_FAILED', 'LOCAL_ACP_COMMAND_INDETERMINATE', 'LOCAL_ACP_COMMAND_COMMITTED_WITH_ERROR'],
      `the disposal failure class is real (${codeD})`).toContain(codeD)
    const factsD = compactionOf(rootD, markD)
    expect(factsD.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === factsD.id), 'Fiber disposal before commit produces no summary').toBe(false)
    expect(codeD !== 'LOCAL_ACP_COMMAND_COMMITTED_WITH_ERROR'
      || factsD.events.some(event => event.type === 'compaction/summary' && eventData(event).compactionId === factsD.id),
    'a committed-with-error classification requires a real summary').toBe(true)
    const sibling = await main.request(acp.methods.agent.session.prompt, {
      sessionId: rootI,
      prompt: [{ type: 'text', text: 'q3 healthy sibling after disposal' }],
    })
    expect(sibling.stopReason, 'the same Host sibling Agent stays healthy after disposal').toBe('end_turn')
    await waitForPromptTurn(scene, rootI, 0, 'q3 healthy sibling after disposal', 'root I sibling turn')

    // ── Root P: a real summary without the clean end is INDETERMINATE, never a
    //    fabricated terminal; the official readback confirms the partial state.
    const rootP = await seedRoot('root P')
    const markP = scene.sessionEvents(rootP)?.length ?? 0
    await lifecycleAction(hostHandle, 'arm-end-failure', { sessionId: rootP }, 'lifecycle-end-failure-armed',
      'the real session.append end-failure arm')
    const requestP = await startCompact(rootP, 'root P')
    releaseFile(`${compactionHold}.release`)
    await waitForWorkEvent(hostHandle,
      event => event.kind === 'lifecycle-end-failure-hit' && event.sessionId === rootP,
      'the injected end failure actually hit')
    const outcomeP = await requestP.pending
    expect(failureCodeOf(outcomeP), 'a summary without a clean end is COMMAND_INDETERMINATE')
      .toBe('LOCAL_ACP_COMMAND_INDETERMINATE')
    await lifecycleAction(hostHandle, 'flush-now', { sessionId: rootP }, 'lifecycle-flush-complete',
      'the official flush persists the partial replacement')
    const factsP = compactionOf(rootP, markP)
    expect(factsP.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === factsP.id), 'the real summary is present').toBe(true)
    expect(factsP.events.some(event => event.type === 'compaction/end'
      && eventData(event).compactionId === factsP.id && eventData(event).error === undefined),
    'the partial replacement has no clean end').toBe(false)
    const queryP = await lifecycleAction(hostHandle, 'cold-read', { sessionId: rootP }, 'lifecycle-cold-read',
      'the official Query readback of the partial replacement')
    const queryPEvents: WorkEvent[] = Array.isArray(queryP.events) ? queryP.events : []
    expect(queryPEvents.some(event => event.compactionId === factsP.id
      && event.type === 'compaction/summary' && event.hasSummary === true),
    'the official Query sees the real partial summary').toBe(true)
    expect(queryPEvents.some(event => event.compactionId === factsP.id
      && event.type === 'compaction/end' && event.error === undefined),
    'the official Query never invents a clean end').toBe(false)

    // ── Root H: a held official post-summary flush keeps the request pending;
    //    a late cancel loses to the real commit and the clean bracket survives.
    const rootH = await seedRoot('root H')
    const markH = scene.sessionEvents(rootH)?.length ?? 0
    const flushReleaseH = join(hostHandle.workloadRoot!, 'failure-classification-flush-release-h')
    flushReleaseHPath = flushReleaseH
    rmSync(flushReleaseH, { force: true })
    const requestH = await startCompact(rootH, 'root H')
    await lifecycleAction(hostHandle, 'arm-hold-flush', { sessionId: rootH, release: flushReleaseH },
      'lifecycle-flush-hold-armed', 'the official post-summary flush hold')
    releaseFile(`${compactionHold}.release`)
    await waitForWorkEvent(hostHandle,
      event => event.kind === 'lifecycle-flush-held' && event.sessionId === rootH,
      'the real post-summary flush is held')
    await main.waitForUpdate(rootH, entry => entry.update.sessionUpdate === 'compaction_update'
      && entry.update.status === 'completed' && entry.update.error === undefined,
    'the H live completed frame before the held flush')
    const framesH = main.updates(rootH)
      .map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'compaction_update')
    const heldIdH = String(framesH[0]?.compactionId ?? '')
    expect(heldIdH.length, 'the held operation owns its live compaction id').toBeGreaterThan(0)
    expect(framesH.some(update => update.compactionId === heldIdH && update.status === 'in_progress'
      && update.summary === undefined), 'the live start frame was delivered').toBe(true)
    expect(framesH.some(update => update.compactionId === heldIdH && update.status === 'in_progress'
      && Array.isArray(update.summary) && update.summary.length > 0), 'the live summary frame was delivered').toBe(true)
    expect(framesH.some(update => update.compactionId === heldIdH && update.status === 'completed'
      && update.error === undefined), 'the live completed frame was delivered before the reply').toBe(true)
    expect(requestH.settled(), 'the command cannot answer while the official flush is held').toBe(false)
    await main.notify(acp.methods.agent.session.cancel, { sessionId: rootH })
    const cancelBarrierH = await main.request(acp.methods.agent.session.list, {})
    expect(cancelBarrierH.sessions, 'the same-carrier list response proves the late cancel was dispatched').toBeDefined()
    expect(requestH.settled(), 'the late cancel does not settle the held command').toBe(false)
    releaseFile(flushReleaseH)
    const outcomeH = await requestH.pending
    expect(outcomeH.ok, 'the real commit wins the held flush').toBe(true)
    if (!outcomeH.ok) throw outcomeH.error
    expect(outcomeH.value.stopReason, 'the committed operation answers end_turn').toBe('end_turn')
    const factsH = compactionOf(rootH, markH)
    expect(factsH.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === factsH.id), 'the committed summary survived the late cancel').toBe(true)
    expect(factsH.events.some(event => event.type === 'compaction/end'
      && eventData(event).compactionId === factsH.id && eventData(event).error === undefined),
    'the clean end survived the late cancel').toBe(true)
    expect(factsH.events.some(event => event.type === 'command/run' && eventData(event).name === 'compact'),
      'the ACP operation never fabricated the native command wrapper').toBe(false)

    // ── Root R: a real post-summary flush rejection is COMMITTED_WITH_ERROR,
    //    not cancelled; no second bracket or retry is allowed.
    const rootR = await seedRoot('root R')
    const markR = scene.sessionEvents(rootR)?.length ?? 0
    const flushReleaseR = join(hostHandle.workloadRoot!, 'failure-classification-flush-release-r')
    flushReleaseRPath = flushReleaseR
    rmSync(flushReleaseR, { force: true })
    await lifecycleAction(hostHandle, 'arm-flush-failure', { sessionId: rootR }, 'lifecycle-flush-failure-armed',
      'the real Session flush failure arm')
    const requestR = await startCompact(rootR, 'root R')
    await lifecycleAction(hostHandle, 'arm-hold-flush', { sessionId: rootR, release: flushReleaseR },
      'lifecycle-flush-hold-armed', 'the held flush for the rejection leg')
    releaseFile(`${compactionHold}.release`)
    await waitForWorkEvent(hostHandle,
      event => event.kind === 'lifecycle-flush-held' && event.sessionId === rootR,
      'the rejection leg flush is held')
    await main.waitForUpdate(rootR, entry => entry.update.sessionUpdate === 'compaction_update'
      && entry.update.status === 'completed' && entry.update.error === undefined,
    'the rejection leg live completed frame before the held flush')
    const framesR = main.updates(rootR)
      .map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'compaction_update')
    const heldIdR = String(framesR[0]?.compactionId ?? '')
    expect(heldIdR.length, 'the rejected operation owns its live compaction id').toBeGreaterThan(0)
    expect(framesR.some(update => update.compactionId === heldIdR && update.status === 'completed'
      && update.error === undefined), 'the live clean end was delivered before the failed flush').toBe(true)
    expect(requestR.settled(), 'the rejected flush keeps the command pending').toBe(false)
    await main.notify(acp.methods.agent.session.cancel, { sessionId: rootR })
    await main.request(acp.methods.agent.session.list, {})
    expect(requestR.settled(), 'the late cancel cannot settle the held rejected flush').toBe(false)
    await expectAcpFailure(
      main.request(acp.methods.agent.session.prompt, {
        sessionId: rootR,
        prompt: [{ type: 'text', text: '/compact' }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_PROMPT_IN_FLIGHT' },
      'overlapping /compact during the held flush',
    )
    releaseFile(flushReleaseR)
    await waitForWorkEvent(hostHandle,
      event => event.kind === 'lifecycle-flush-failure-hit' && event.sessionId === rootR,
      'the real flush failure actually hit')
    const outcomeR = await requestR.pending
    expect(failureCodeOf(outcomeR), 'a failed flush after the clean bracket is COMMITTED_WITH_ERROR')
      .toBe('LOCAL_ACP_COMMAND_COMMITTED_WITH_ERROR')
    // The classification is not retried; this is a later legal flush of the
    // already committed bracket, so the cold readback has a durable source.
    await lifecycleAction(hostHandle, 'flush-now', { sessionId: rootR }, 'lifecycle-flush-complete',
      'the legal flush of the committed R bracket')
    const factsR = compactionOf(rootR, markR)
    expect(factsR.starts, 'no retry or second bracket was created').toHaveLength(1)
    expect(factsR.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === heldIdR), 'the R operation committed its summary before the failed flush').toBe(true)
    expect(factsR.events.some(event => event.type === 'compaction/end'
      && eventData(event).compactionId === heldIdR && eventData(event).error === undefined),
    'the R operation committed its clean end before the failed flush').toBe(true)
    const afterReject = await main.request(acp.methods.agent.session.prompt, {
      sessionId: rootR,
      prompt: [{ type: 'text', text: 'q3 healthy after committed-with-error' }],
    })
    expect(afterReject.stopReason, 'a next ordinary operation succeeds after the classification').toBe('end_turn')
    await waitForPromptTurn(scene, rootR, 0, 'q3 healthy after committed-with-error', 'root R recovery turn')

    // ── Warm official load: H replays its clean bracket, P its partial
    //    summary with no fabricated terminal.
    expect(await main.request(acp.methods.agent.session.close, { sessionId: rootH }),
      'the H View closes before the fresh load').toEqual({})
    expect(await main.request(acp.methods.agent.session.close, { sessionId: rootP }),
      'the P View closes before the fresh load').toEqual({})
    const loaderOpened = await openRawView(scene, hostHandle, 'failure-classification-warm-loader', { session: { compaction: {} } })
    const loader = loaderOpened.view
    extraViews.push(loader)
    extraCarriers.push(loaderOpened.carrier)
    const hLoadCut = loader.updates(rootH).length
    const hLoad = await loader.request(acp.methods.agent.session.load, {
      sessionId: rootH,
      cwd: workspace,
      mcpServers: [],
    })
    expect(hLoad !== null && typeof hLoad === 'object', 'the H Session loads on a fresh connection').toBe(true)
    const hLoadFrames = loader.updates(rootH).slice(hLoadCut).map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'compaction_update' && update.compactionId === heldIdH)
    expect(hLoadFrames.map(frame => frame.status), 'the warm load replays the clean H bracket')
      .toEqual(['in_progress', 'in_progress', 'completed'])
    expect(hLoadFrames.some(frame => Array.isArray(frame.summary) && frame.summary.length > 0),
      'the warm H load replays the complete summary').toBe(true)
    const pLoadCut = loader.updates(rootP).length
    const pLoad = await loader.request(acp.methods.agent.session.load, {
      sessionId: rootP,
      cwd: workspace,
      mcpServers: [],
    })
    expect(pLoad !== null && typeof pLoad === 'object', 'the P Session loads on a fresh connection').toBe(true)
    const pLoadFrames = loader.updates(rootP).slice(pLoadCut).map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'compaction_update' && update.compactionId === factsP.id)
    expect(pLoadFrames.some(frame => frame.status === 'in_progress' && Array.isArray(frame.summary)
      && frame.summary.length > 0), 'the warm P load exposes the partial summary as in_progress').toBe(true)
    expect(pLoadFrames.some(frame => frame.status === 'completed' || frame.status === 'failed'),
      'the warm P load never invents a partial terminal').toBe(false)
    await releaseExtra(loader, loaderOpened.carrier)
    await main.close()
    main = undefined
    await carrier.close()
    carrier = undefined
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(hostHandle)
    host = undefined

    // ── Cold readback on a genuine new Host, through the official Query only.
    const coldHost = await scene.startHost({ scenario: 'acp-command' })
    host = coldHost
    const coldIdentity = hostIdentity(await scene.hostStatus(coldHost))
    expect(coldIdentity.hostPid, 'the cold read runs on a new Host process').not.toBe(identityBefore.hostPid)
    expect(coldIdentity.instanceId, 'the cold read runs on a new Host instance').not.toBe(identityBefore.instanceId)
    expect(coldIdentity.scopeId, 'the cold Host keeps the profile scope').toBe(identityBefore.scopeId)
    const coldRead = async (sessionId: string, label: string): Promise<WorkEvent> =>
      await lifecycleAction(coldHost, 'cold-read', { sessionId }, 'lifecycle-cold-read', label)
    const hCold = await coldRead(rootH, 'the cold readback of the committed held flush')
    const hColdEvents = (Array.isArray(hCold.events) ? hCold.events : []).filter((event: WorkEvent) =>
      event.compactionId === heldIdH)
    expect(hColdEvents.some(event => event.type === 'compaction/start'), 'the clean H bracket persists its start').toBe(true)
    expect(hColdEvents.some(event => event.type === 'compaction/summary' && event.hasSummary === true),
      'the clean H bracket persists its summary').toBe(true)
    expect(hColdEvents.some(event => event.type === 'compaction/end' && event.error === undefined),
      'the clean H bracket persists its clean end').toBe(true)
    const pCold = await coldRead(rootP, 'the cold readback of the partial replacement')
    const pColdEvents = (Array.isArray(pCold.events) ? pCold.events : []).filter((event: WorkEvent) =>
      event.compactionId === factsP.id)
    expect(pColdEvents.some(event => event.type === 'compaction/start'), 'the partial replacement persists its start').toBe(true)
    expect(pColdEvents.some(event => event.type === 'compaction/summary' && event.hasSummary === true),
      'the partial replacement persists its real summary').toBe(true)
    expect(pColdEvents.some(event => event.type === 'compaction/end' && event.error === undefined),
      'the partial replacement still has no clean end after the cold read').toBe(false)
    const rCold = await coldRead(rootR, 'the cold readback of the committed-with-error operation')
    const rColdEvents = (Array.isArray(rCold.events) ? rCold.events : []).filter((event: WorkEvent) =>
      event.compactionId === heldIdR)
    expect(rColdEvents.some(event => event.type === 'compaction/start'), 'the R operation persists its own start').toBe(true)
    const rDurableSummary = factsR.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === heldIdR)
    const rDurableCleanEnd = factsR.events.some(event => event.type === 'compaction/end'
      && eventData(event).compactionId === heldIdR && eventData(event).error === undefined)
    const rColdSummary = rColdEvents.some(event => event.type === 'compaction/summary' && event.hasSummary === true)
    const rColdCleanEnd = rColdEvents.some(event => event.type === 'compaction/end' && event.error === undefined)
    expect(rColdSummary, 'the cold readback preserves the durable summary presence').toBe(rDurableSummary)
    expect(rColdCleanEnd, 'the cold readback preserves the durable clean-end presence').toBe(rDurableCleanEnd)
    // The original COMMITTED_WITH_ERROR classification is not rewritten by a
    // later legal flush. The observed cold booleans above are reported in the
    // PR evidence; the test does not force an outcome the contract leaves open.
    expect(hostIdentity(await scene.hostStatus(coldHost)), 'the cold Host identity stays stable').toEqual(coldIdentity)
    await scene.stopHost(coldHost)
    host = undefined
  } catch (error) {
    primaryError = error
  } finally {
    if (typeof host?.workloadRoot === 'string') {
      for (const path of [join(host.workloadRoot, 'acp-command-compaction-hold.release')]) {
        try { releaseFile(path) } catch (error) { cleanupErrors.push(asError(error)) }
      }
    }
    for (const path of [flushReleaseHPath, flushReleaseRPath]) {
      if (path === undefined) continue
      try { releaseFile(path) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const tracked of owned) {
      if (tracked.settled()) continue
      try {
        const outcome = await tracked.pending
        if (!outcome.ok) cleanupErrors.push(asError(outcome.error))
      } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await main?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await carrier?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    for (const ownedCarrier of extraCarriers) {
      if (ownedCarrier.kind !== 'stdio') continue
      try { await ownedCarrier.endInput() } catch (error) { cleanupErrors.push(asError(error)) }
      try { await ownedCarrier.waitTerminal(60_000) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const view of extraViews) {
      try { await view.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const ownedCarrier of extraCarriers) {
      try { await ownedCarrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await scene.dispose() } catch (error) { cleanupErrors.push(asError(error)) }
  }
  if (cleanupErrors.length === 0) {
    if (primaryError !== undefined) throw primaryError
    return
  }
  throw new AggregateError(
    primaryError === undefined ? cleanupErrors : [primaryError, ...cleanupErrors],
    primaryError === undefined ? 'ACP command failure classification case cleanup failed'
      : 'ACP command failure classification case and cleanup failed',
  )
})

/** One real stdio MCP declaration with an independent attempt tag/proof/nonce. */
function stdioDeclaration(
  host: SplitProcessHostHandle,
  options: { readonly tag: string; readonly proof: string; readonly nonce: string },
): Record<string, unknown> {
  const serverPath = host.scopedMcpServerPath
  if (typeof serverPath !== 'string' || serverPath === '') {
    throw new Error('the command Host exposes no real scoped MCP stdio server path')
  }
  return {
    name: 'q4scope',
    command: process.execPath,
    args: [serverPath],
    env: [
      { name: 'B0_FIXTURE_PROOF', value: options.proof },
      { name: 'B0_SERVER_TAG', value: options.tag },
      { name: 'B0_RUN_NONCE', value: options.nonce },
    ],
  }
}

function readProof(path: string): WorkEvent[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line) as WorkEvent]
    } catch {
      return []
    }
  })
}

async function waitForProof(
  proofPath: string,
  predicate: (line: WorkEvent) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<WorkEvent> {
  return await waitFor(label, () => readProof(proofPath).find(predicate), record => record !== undefined, timeoutMs) as WorkEvent
}

/** The production lease owns the child that actually received initialize. */
async function realChildIdentity(proofPath: string, tag: string, label: string): Promise<KernelProcessIdentity> {
  const record = await waitForProof(proofPath,
    line => line.kind === 'initialize' && line.tag === tag, `${label}: real stdio initialize`)
  const pid = Number(record.pid)
  expect(Number.isInteger(pid) && pid > 0, `${label}: the proof names a real child pid`).toBe(true)
  const observed = readKernelProcess(pid)
  if (observed.kind !== 'alive') {
    throw new Error(`${label}: the proof names no live kernel process (${JSON.stringify({ pid, observed })})`)
  }
  return observed.identity
}

async function waitForChildTerminal(identity: KernelProcessIdentity, label: string): Promise<void> {
  const classification = await waitFor(label, () => sameKernelProcess(identity, readKernelProcess(identity.pid)),
    value => value === 'gone' || value === 'different', 120_000)
  expect(classification === 'gone' || classification === 'different', `${label}: the exact child reached a kernel terminal`)
    .toBe(true)
}

test('close, EOF and runtime Off fence the ACP claim until the official terminal and reattach', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  let primary: SplitAcpViewClient | undefined
  let primaryCarrier: AcpCarrier | undefined
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  const owned: Tracked<Record<string, any>>[] = []
  let offFlushRelease: string | undefined
  let eofFlushRelease: string | undefined
  const extraViews: SplitAcpViewClient[] = []
  const extraCarriers: AcpCarrier[] = []
  const releaseExtra = async (view: SplitAcpViewClient, ownedCarrier: AcpCarrier): Promise<void> => {
    await view.close()
    const viewIndex = extraViews.indexOf(view)
    if (viewIndex >= 0) extraViews.splice(viewIndex, 1)
    await ownedCarrier.close()
    const carrierIndex = extraCarriers.indexOf(ownedCarrier)
    if (carrierIndex >= 0) extraCarriers.splice(carrierIndex, 1)
  }
  let tui: SplitProcessClient | undefined
  try {
    host = await scene.startHost({ scenario: 'acp-command' })
    const hostHandle = host
    expect(hostHandle.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    expect(hostHandle.scopedMcpServerPath, 'the command Host exposes the real scoped MCP fixture').toBeTypeOf('string')
    const workspace = makeProjectRoot(join(scene.workDir, 'carrier-fence-workspace'))
    const controlWorkspace = makeProjectRoot(join(scene.workDir, 'carrier-fence-control-workspace'))
    const compactionHold = join(hostHandle.workloadRoot!, 'acp-command-compaction-hold')
    const identityBefore = hostIdentity(await scene.hostStatus(hostHandle))
    peer = await enableAcp(scene)

    const seedSession = async (
      view: SplitAcpViewClient,
      label: string,
      options: { readonly mcp: boolean; readonly tag: string; readonly proof: string; readonly nonce: string },
    ): Promise<{ readonly sessionId: string; readonly child?: KernelProcessIdentity }> => {
      const created = await view.request(acp.methods.agent.session.new, {
        cwd: workspace,
        mcpServers: options.mcp ? [stdioDeclaration(hostHandle, options)] : [],
      })
      const sessionId = String(created.sessionId ?? '')
      expect(sessionId.length, `${label}: a real root Session`).toBeGreaterThan(0)
      const child = options.mcp ? await realChildIdentity(options.proof, options.tag, `${label} child`) : undefined
      const seed = await view.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: HISTORY_PROMPT }],
      })
      expect(seed.stopReason, `${label}: the long-context seed end_turn`).toBe('end_turn')
      await waitForPromptTurn(scene, sessionId, 0, HISTORY_PROMPT, `${label}: seed turn`)
      return { sessionId, ...(child === undefined ? {} : { child }) }
    }
    const startHeldCompact = async (view: SplitAcpViewClient, sessionId: string, label: string): Promise<Tracked<Record<string, any>>> => {
      resetHold(compactionHold)
      const request = track(view.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: '/compact' }],
      }))
      owned.push(request)
      await waitFor(`${label}: the real summarizer entered`, () => existsSync(`${compactionHold}.entered`), entered => entered)
      expect(request.settled(), `${label}: the command is unsettled while the summarizer is held`).toBe(false)
      return request
    }
    const compactionBracket = (sessionId: string, mark: number): {
      readonly events: SessionEvent[]
      readonly id: string
    } => {
      const events = (scene.sessionEvents(sessionId) ?? []).slice(mark)
      const start = events.find(event => event.type === 'compaction/start')
      const id = String(eventData(start).compactionId ?? '')
      expect(id.length, 'the fenced operation owns a real compaction id').toBeGreaterThan(0)
      return { events, id }
    }

    // ── Close leg: a held precommit command is cancelled by the owned close,
    //    the close answers only after the original terminal, and the real MCP
    //    child retires behind it.
    const primaryOpened = await openRawView(scene, hostHandle, 'carrier-fence-close', { session: { compaction: {} } })
    primary = primaryOpened.view
    primaryCarrier = primaryOpened.carrier
    const closeProof = join(hostHandle.workloadRoot!, 'carrier-fence-close-mcp.jsonl')
    const closeA = await seedSession(primary, 'close A', {
      mcp: true, tag: 'carrier-fence-close', proof: closeProof, nonce: `carrier-fence-close-${randomUUID().slice(0, 8)}`,
    })
    const closeMark = scene.sessionEvents(closeA.sessionId)?.length ?? 0
    const closeCompact = await startHeldCompact(primary, closeA.sessionId, 'close leg')
    let promptSettled = false
    void closeCompact.pending.then(() => { promptSettled = true })
    const closeRequest = track(primary.request(acp.methods.agent.session.close, { sessionId: closeA.sessionId }))
    owned.push(closeRequest)
    const closeBarrier = await primary.request(acp.methods.agent.session.list, {})
    expect(closeBarrier.sessions, 'the close handler was entered before the later list response').toBeDefined()
    await waitFor('the close drove the real provider abort',
      () => existsSync(`${compactionHold}.aborted`), aborted => aborted, 30_000)
    releaseFile(`${compactionHold}.release`)
    const closeOutcome = await closeRequest.pending
    expect(closeOutcome.ok, 'the owned close settles successfully').toBe(true)
    if (!closeOutcome.ok) throw closeOutcome.error
    expect(closeOutcome.value, 'the owned close returns the standard empty detach').toEqual({})
    expect(promptSettled, 'the close answered only after the original command terminal').toBe(true)
    const closePromptOutcome = await closeCompact.pending
    expect(closePromptOutcome.ok, 'the held command still settles its real outcome').toBe(true)
    if (!closePromptOutcome.ok) throw closePromptOutcome.error
    expect(closePromptOutcome.value.stopReason, 'close during the precommit hold settles the command as cancelled')
      .toBe('cancelled')
    const closeFacts = compactionBracket(closeA.sessionId, closeMark)
    expect(closeFacts.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === closeFacts.id), 'close before commit writes no summary').toBe(false)
    expect(closeFacts.events.some(event => event.type === 'compaction/end'
      && eventData(event).compactionId === closeFacts.id && typeof eventData(event).error === 'string'),
    'close before commit closes the failed bracket').toBe(true)
    await waitForChildTerminal(closeA.child!, 'close leg real child terminal')
    expect(await primary.request(acp.methods.agent.session.close, { sessionId: closeA.sessionId }),
      'a repeated close stays idempotent').toEqual({})
    const closeResume = await resumeUntilAttachable(primary, closeA.sessionId, workspace,
      'the same connection reattaches after the terminal')
    expect(closeResume !== null && typeof closeResume === 'object', 'the same connection reattaches after the terminal')
      .toBe(true)
    const closePrompt = await primary.request(acp.methods.agent.session.prompt, {
      sessionId: closeA.sessionId,
      prompt: [{ type: 'text', text: 'q4 healthy after close' }],
    })
    expect(closePrompt.stopReason, 'the reattached same-carrier View serves a real turn').toBe('end_turn')
    await waitForPromptTurn(scene, closeA.sessionId, 0, 'q4 healthy after close', 'close recovery turn')
    expect(await primary.request(acp.methods.agent.session.close, { sessionId: closeA.sessionId }),
      'the recovered View closes').toEqual({})
    await primary.close()
    primary = undefined
    await primaryCarrier.close()
    primaryCarrier = undefined

    // ── Off leg: runtime Off retires delivery but never releases the held
    //    command claim; On still fences it until the flush terminal, then a
    //    fresh View reattaches without stale output.
    const offOpened = await openRawView(scene, hostHandle, 'carrier-fence-off', { session: { compaction: {} } })
    const offView = offOpened.view
    const offCarrier = offOpened.carrier
    extraViews.push(offView)
    extraCarriers.push(offCarrier)
    const offProof = join(hostHandle.workloadRoot!, 'carrier-fence-off-mcp.jsonl')
    const offA = await seedSession(offView, 'off A', {
      mcp: true, tag: 'carrier-fence-off', proof: offProof, nonce: `carrier-fence-off-${randomUUID().slice(0, 8)}`,
    })
    const offControl = String((await offView.request(acp.methods.agent.session.new, {
      cwd: controlWorkspace,
      mcpServers: [],
    })).sessionId)
    const q4TuiHome = join(scene.workDir, 'carrier-fence-off-tui-home')
    mkdirSync(q4TuiHome, { recursive: true, mode: 0o700 })
    tui = await scene.startClient({
      label: 'carrier-fence-off-tui',
      home: q4TuiHome,
      cwd: controlWorkspace,
      sessionId: offControl,
    })
    await tui.waitForSurfaceStatus(record => record.sessionOpen === true
      && record.openSessionId === offControl && record.surfaceMounted === true
      && record.transport === 'connected', 'the control TUI mounted its own Session')
    await waitForFrame(tui, frame => frame.includes('❯'), 'the control TUI composer')
    const offMark = scene.sessionEvents(offA.sessionId)?.length ?? 0
    const offRelease = join(hostHandle.workloadRoot!, 'carrier-fence-off-flush-release')
    offFlushRelease = offRelease
    rmSync(offRelease, { force: true })
    const offCompact = await startHeldCompact(offView, offA.sessionId, 'off leg')
    await lifecycleAction(hostHandle, 'arm-hold-flush', { sessionId: offA.sessionId, release: offRelease },
      'lifecycle-flush-hold-armed', 'the Off leg post-summary flush hold')
    releaseFile(`${compactionHold}.release`)
    await waitForWorkEvent(hostHandle,
      event => event.kind === 'lifecycle-flush-held' && event.sessionId === offA.sessionId,
      'the Off leg flush is held')
    await offView.waitForUpdate(offA.sessionId, entry => entry.update.sessionUpdate === 'compaction_update'
      && entry.update.status === 'completed' && entry.update.error === undefined,
    'the Off leg live completed frame')
    const offFrames = offView.updates(offA.sessionId).map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'compaction_update')
    expect(offFrames.some(update => update.status === 'completed' && update.error === undefined),
      'the Off leg delivers its live completed frame before the hold action').toBe(true)
    expect(offCompact.settled(), 'the Off leg command is pending while the flush is held').toBe(false)
    expect(await scene.acpAccess(peer, false), 'the runtime ACP listener is disabled').toMatchObject({
      ok: true,
      status: 'disabled',
    })
    const offTerminal = await offCarrier.waitTerminal(120_000)
    expect(['socket-close', 'transport-error'], 'the old carrier reached its real terminal')
      .toContain(offTerminal.kind)
    const offOutcome = await offCompact.pending
    expect(offOutcome.ok, 'Off never fabricates a command success').toBe(false)
    expect(hostIdentity(await scene.hostStatus(hostHandle)), 'Off never replaces the Host').toEqual(identityBefore)
    const offTurnBefore = scene.sessionEvents(offControl)?.length ?? 0
    await tui.submit('q4 control TUI while ACP is off')
    const offControlEnd = await scene.waitForSessionEvent(offControl, offTurnBefore,
      event => event.type === 'turn/end', 'the control TUI turn completes while ACP is off')
    expect(eventData(offControlEnd).reason?.kind, 'the control TUI turn completed normally').toBe('completed')
    expect(await scene.acpAccess(peer, true), 'the runtime ACP listener is enabled again').toMatchObject({
      ok: true,
      status: 'enabled',
    })
    const offProbeOpened = await openRawView(scene, hostHandle, 'carrier-fence-off-probe', {})
    const offProbe = offProbeOpened.view
    const offProbeCarrier = offProbeOpened.carrier
    extraViews.push(offProbe)
    extraCarriers.push(offProbeCarrier)
    await expectFencedAttach(
      offProbe.request(acp.methods.agent.session.resume, { sessionId: offA.sessionId, cwd: workspace }),
      'the held Off claim still fences the Session after On',
    )
    expect(sameKernelProcess(offA.child!, readKernelProcess(offA.child!.pid)),
      'Off/On never retires the still-fenced real MCP child').toBe('same')
    releaseFile(offRelease)
    await waitForChildTerminal(offA.child!, 'Off leg real child terminal after the flush release')
    const offFacts = compactionBracket(offA.sessionId, offMark)
    expect(offFacts.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === offFacts.id), 'the Off leg committed its summary').toBe(true)
    expect(offFacts.events.some(event => event.type === 'compaction/end'
      && eventData(event).compactionId === offFacts.id && eventData(event).error === undefined),
    'the Off leg committed its clean end').toBe(true)
    const offResumeCut = offProbe.updates().length
    await resumeUntilAttachable(offProbe, offA.sessionId, workspace,
      'the Off leg claim released after its real terminal')
    const offResumeUpdates = offProbe.updates().slice(offResumeCut)
      .map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk')
    expect(offResumeUpdates, 'the post-Off resume replays no conversation history').toEqual([])
    const offPromptCut = offProbe.updates().length
    const offFresh = await offProbe.request(acp.methods.agent.session.prompt, {
      sessionId: offA.sessionId,
      prompt: [{ type: 'text', text: 'q4 healthy after off and on' }],
    })
    expect(offFresh.stopReason, 'the new post-Off View serves a real prompt').toBe('end_turn')
    await waitForPromptTurn(scene, offA.sessionId, 0, 'q4 healthy after off and on', 'Off recovery turn')
    const offFreshText = offProbe.updates().slice(offPromptCut)
      .map(entry => String(entry.update.content?.text ?? ''))
      .join('')
    expect(offFreshText.includes('Compacted'), 'the new View never receives the old generation result').toBe(false)
    expect(await offProbe.request(acp.methods.agent.session.close, { sessionId: offA.sessionId }),
      'the Off recovery View closes').toEqual({})
    await releaseExtra(offView, offCarrier)
    await releaseExtra(offProbe, offProbeCarrier)
    await tui.exitGracefully()
    tui = undefined

    // ── EOF/output leg: the real public stdio parent dies while the Host
    //    post-summary flush is still held; the claim stays fenced until that
    //    terminal, then a fresh raw View reattaches without stale output.
    const eofOpened = await openStdioView(scene, hostHandle, 'carrier-fence-eof', { session: { compaction: {} } })
    const eofView = eofOpened.view
    const eofCarrier = eofOpened.carrier
    extraViews.push(eofView)
    extraCarriers.push(eofCarrier)
    const eofProof = join(hostHandle.workloadRoot!, 'carrier-fence-eof-mcp.jsonl')
    const eofA = await seedSession(eofView, 'eof A', {
      mcp: true, tag: 'carrier-fence-eof', proof: eofProof, nonce: `carrier-fence-eof-${randomUUID().slice(0, 8)}`,
    })
    const eofMark = scene.sessionEvents(eofA.sessionId)?.length ?? 0
    const eofRelease = join(hostHandle.workloadRoot!, 'carrier-fence-eof-flush-release')
    eofFlushRelease = eofRelease
    rmSync(eofRelease, { force: true })
    const eofCompact = await startHeldCompact(eofView, eofA.sessionId, 'EOF leg')
    await lifecycleAction(hostHandle, 'arm-hold-flush', { sessionId: eofA.sessionId, release: eofRelease },
      'lifecycle-flush-hold-armed', 'the EOF leg post-summary flush hold')
    releaseFile(`${compactionHold}.release`)
    await waitForWorkEvent(hostHandle,
      event => event.kind === 'lifecycle-flush-held' && event.sessionId === eofA.sessionId,
      'the EOF leg flush is held')
    await eofView.waitForUpdate(eofA.sessionId, entry => entry.update.sessionUpdate === 'compaction_update'
      && entry.update.status === 'completed' && entry.update.error === undefined,
    'the EOF leg live completed frame')
    const eofFrames = eofView.updates(eofA.sessionId).map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'compaction_update')
    expect(eofFrames.some(update => update.status === 'completed' && update.error === undefined),
      'the EOF leg delivers its live completed frame before the transport death').toBe(true)
    expect(eofCompact.settled(), 'the EOF leg command is pending while the flush is held').toBe(false)
    await eofCarrier.breakOutput()
    await eofCarrier.endInput()
    const eofTerminal = await eofCarrier.waitTerminal(120_000)
    expect(eofTerminal.kind, 'the public parent reached its real process terminal').toBe('exit')
    const eofOutcome = await eofCompact.pending
    expect(eofOutcome.ok, 'the dead public transport never fabricates a command success').toBe(false)
    const eofProbeOpened = await openRawView(scene, hostHandle, 'carrier-fence-eof-probe', {})
    const eofProbe = eofProbeOpened.view
    const eofProbeCarrier = eofProbeOpened.carrier
    extraViews.push(eofProbe)
    extraCarriers.push(eofProbeCarrier)
    await expectFencedAttach(
      eofProbe.request(acp.methods.agent.session.resume, { sessionId: eofA.sessionId, cwd: workspace }),
      'the dead public delivery still fences the exact claim',
    )
    expect(sameKernelProcess(eofA.child!, readKernelProcess(eofA.child!.pid)),
      'the fenced command still owns its live real MCP child').toBe('same')
    releaseFile(eofRelease)
    await waitForChildTerminal(eofA.child!, 'EOF leg real child terminal after the flush release')
    const eofFacts = compactionBracket(eofA.sessionId, eofMark)
    expect(eofFacts.events.some(event => event.type === 'compaction/summary'
      && eventData(event).compactionId === eofFacts.id), 'the EOF leg committed its summary').toBe(true)
    expect(eofFacts.events.some(event => event.type === 'compaction/end'
      && eventData(event).compactionId === eofFacts.id && eventData(event).error === undefined),
    'the EOF leg committed its clean end').toBe(true)
    const eofResumeCut = eofProbe.updates().length
    await resumeUntilAttachable(eofProbe, eofA.sessionId, workspace,
      'the EOF claim released after its real terminal')
    expect(eofProbe.updates().slice(eofResumeCut)
      .map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk'),
    'the post-EOF resume replays no history').toEqual([])
    const eofPromptCut = eofProbe.updates().length
    const eofFresh = await eofProbe.request(acp.methods.agent.session.prompt, {
      sessionId: eofA.sessionId,
      prompt: [{ type: 'text', text: 'q4 healthy after eof' }],
    })
    expect(eofFresh.stopReason, 'the post-EOF View serves a real prompt').toBe('end_turn')
    await waitForPromptTurn(scene, eofA.sessionId, 0, 'q4 healthy after eof', 'EOF recovery turn')
    const eofStale = eofProbe.updates().slice(eofPromptCut)
      .map(entry => String(entry.update.content?.text ?? ''))
      .join('')
    expect(eofStale.includes('Compacted'), 'the post-EOF View receives no stale result').toBe(false)
    expect(await eofProbe.request(acp.methods.agent.session.close, { sessionId: eofA.sessionId }),
      'the EOF recovery View closes').toEqual({})
    await releaseExtra(eofView, eofCarrier)
    await releaseExtra(eofProbe, eofProbeCarrier)
    expect(hostIdentity(await scene.hostStatus(hostHandle)), 'the same Host identity survived Close/Off/EOF')
      .toEqual(identityBefore)
    expect(await scene.acpAccess(peer), 'the listener is still enabled after the whole case').toMatchObject({
      ok: true,
      status: 'enabled',
    })
  } catch (error) {
    primaryError = error
  } finally {
    if (typeof host?.workloadRoot === 'string') {
      for (const path of [join(host.workloadRoot, 'acp-command-compaction-hold.release')]) {
        try { releaseFile(path) } catch (error) { cleanupErrors.push(asError(error)) }
      }
    }
    for (const path of [offFlushRelease, eofFlushRelease]) {
      if (path === undefined) continue
      try { releaseFile(path) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const tracked of owned) {
      if (tracked.settled()) continue
      try {
        const outcome = await tracked.pending
        if (!outcome.ok) cleanupErrors.push(asError(outcome.error))
      } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await tui?.exitGracefully() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await primary?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    try { await primaryCarrier?.close() } catch (error) { cleanupErrors.push(asError(error)) }
    for (const ownedCarrier of extraCarriers) {
      if (ownedCarrier.kind !== 'stdio') continue
      try { await ownedCarrier.endInput() } catch (error) { cleanupErrors.push(asError(error)) }
      try { await ownedCarrier.waitTerminal(60_000) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const view of extraViews) {
      try { await view.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const ownedCarrier of extraCarriers) {
      try { await ownedCarrier.close() } catch (error) { cleanupErrors.push(asError(error)) }
    }
    if (peer !== undefined) {
      try { await scene.finishEntry(peer) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try { await scene.dispose() } catch (error) { cleanupErrors.push(asError(error)) }
  }
  if (cleanupErrors.length === 0) {
    if (primaryError !== undefined) throw primaryError
    return
  }
  throw new AggregateError(
    primaryError === undefined ? cleanupErrors : [primaryError, ...cleanupErrors],
    primaryError === undefined ? 'ACP command fence case cleanup failed' : 'ACP command fence case and cleanup failed',
  )
})
