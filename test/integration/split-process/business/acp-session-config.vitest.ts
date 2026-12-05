/**
 * Split-process business anchor: session mode, Team and model configuration.
 *
 * One real packed Host and a real shared TUI own the official PlanModeController,
 * root Agent Team boolean, Session model/effort selection and blank-session
 * preset recomposition. A public stdio ACP View reads/writes those exact
 * authorities and survives a genuine cold Host restart; the controlled provider
 * model and the run-owned workspaces are the stand-ins.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import * as acp from '@agentclientprotocol/sdk'
import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  keepAndDisconnect,
  type AcpCarrier,
  type QualificationClientHandle,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { SplitAcpViewClient } from '../../../support/split-acp-view-client.ts'
import { makeProjectRoot, waitForFrame } from '../../../support/split-process-skills-ui.ts'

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

const MODEL_PROVIDER = 'c1-qualification'
const EXTRA_MODEL = 'c1-model-b'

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

async function openRawView(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
  capabilities: Record<string, unknown>,
): Promise<{ readonly carrier: AcpCarrier; readonly view: SplitAcpViewClient }> {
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

function releaseFile(path: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, 'release\n', { mode: 0o600 })
}

function workEvents(host: SplitProcessHostHandle): WorkEvent[] {
  if (typeof host.workloadRoot !== 'string' || host.workloadRoot === '') return []
  return fixtureHelpers.readC1WorkEvents(host.workloadRoot)
}

async function lifecycleAction(
  host: SplitProcessHostHandle,
  action: string,
  fields: Record<string, unknown>,
  expectedKind: string,
  label: string,
): Promise<WorkEvent> {
  const root = host.workloadRoot
  if (typeof root !== 'string' || root === '') throw new Error('the config Host exposes no workload root')
  const actionId = `session-config-${randomUUID()}`
  const target = join(root, 'lifecycle-control', `action-${actionId}-${action}.json`)
  const temporary = `${target}.tmp-${actionId}`
  writeFileSync(temporary, JSON.stringify({ action, ...fields }), { mode: 0o600 })
  renameSync(temporary, target)
  return await fixtureHelpers.waitForC1WorkEvent(
    root,
    event => event.kind === expectedKind
      && (fields.sessionId === undefined || event.sessionId === fields.sessionId),
    label,
    180_000,
  )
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

function configOption(options: unknown, id: string): Record<string, any> | undefined {
  return (Array.isArray(options) ? options : []).find((option: Record<string, any>) => option?.id === id)
}

function optionValues(option: Record<string, any> | undefined): unknown[] {
  return (option?.options ?? []).flatMap((entry: Record<string, any>) =>
    Array.isArray(entry.options) ? entry.options : [entry]).map((entry: Record<string, any>) => entry.value)
}

function modelRouteValues(options: unknown): unknown[] {
  const option = configOption(options, 'model')
  return (option?.options ?? []).flatMap((group: Record<string, any>) => group.options ?? [])
    .map((entry: Record<string, any>) => entry.value)
}

function modelValue(modelId: string): string {
  return JSON.stringify([MODEL_PROVIDER, modelId])
}


/** Close the real model/config picker with bounded Escape keystrokes and painted observation. */
async function closeModelPicker(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await client.press('Escape')
    try {
      await waitForFrame(client, frame => !frame.includes('Tab Team')
        && !frame.includes('Tab model') && !frame.includes('Toggle [Enter]'),
      `${label}: the picker is painted closed`, 5_000)
      return
    } catch { /* still open: one bounded keystroke at a time */ }
  }
  throw new Error(`${label}: the model picker stayed open after bounded Escape keystrokes`)
}

async function submitTuiLine(client: SplitProcessClient, text: string, label: string): Promise<void> {
  await client.press('Ctrl+U')
  await client.type(text)
  await waitForFrame(client, frame => frame.includes(text), `${label}: the exact draft is painted`)
  await client.press('Enter')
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

test('session mode, Team and model writes stay durable across the ACP wire and a cold Host', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let peer: QualificationClientHandle | undefined
  let main: SplitAcpViewClient | undefined
  let stdio: AcpCarrier | undefined
  let raw: SplitAcpViewClient | undefined
  let rawCarrier: AcpCarrier | undefined
  let tui: SplitProcessClient | undefined
  let primaryError: unknown
  const cleanupErrors: Error[] = []
  const owned: Tracked<Record<string, any>>[] = []
  let teamHoldPath: string | undefined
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
    host = await scene.startHost({ scenario: 'acp-session-config' })
    const hostHandle = host
    expect(hostHandle.ready.localHost?.scopeId, 'the started Host is this Scene scope').toBe(scene.scope.scopeId)
    const workspaceA = makeProjectRoot(join(scene.workDir, 'session-config-workspace-a'))
    const workspaceB = makeProjectRoot(join(scene.workDir, 'session-config-workspace-b'))
    const identityBefore = hostIdentity(await scene.hostStatus(hostHandle))
    peer = await enableAcp(scene)

    const f1TuiHome = join(scene.workDir, 'session-config-tui-home')
    mkdirSync(f1TuiHome, { recursive: true, mode: 0o700 })
    tui = await scene.startClient({ label: 'session-config-tui', home: f1TuiHome, cwd: workspaceA })
    const tuiClient = tui
    await waitForFrame(tuiClient, frame => frame.includes('❯'), 'the session-config TUI composer')
    const existing = new Set(await scene.sessionIds())
    await tuiClient.submit('f1 seeded root')
    const sessionA = await scene.waitForNewSessionId(existing, 'the session-config TUI root Session')
    await tuiClient.waitForSurfaceStatus(record => record.sessionOpen === true
      && record.openSessionId === sessionA && record.surfaceMounted === true
      && record.transport === 'connected', 'the session-config TUI mounted the exact root')
    await waitForPromptTurn(scene, sessionA, 0, 'f1 seeded root', 'the session-config root seed turn')
    const pub = await openStdioView(scene, hostHandle, 'session-config-public', {
      session: { configOptions: { boolean: {} } },
      elicitation: { form: {} },
    })
    main = pub.view
    stdio = pub.carrier
    const acpMain = pub.view
    const rawOpened = await openRawView(scene, hostHandle, 'session-config-baseline', {})
    raw = rawOpened.view
    rawCarrier = rawOpened.carrier

    // ── Initial committed facts: default/plan modes, default mode row, root
    //    Team=false and the real default model.
    const resumed = await acpMain.request(acp.methods.agent.session.resume, { sessionId: sessionA, cwd: workspaceA })
    const knownModel = configOption(resumed.configOptions, 'model')?.currentValue
    expect(typeof knownModel === 'string' && knownModel.length > 0, 'the root known model is a real value').toBe(true)
    expect(resumed.modes?.currentModeId, 'a fresh root reads its committed default mode').toBe('default')
    expect((resumed.modes?.availableModes ?? []).map((mode: Record<string, any>) => mode.id).join(','))
      .toBe('default,plan')
    expect(configOption(resumed.configOptions, 'mode')?.currentValue, 'the mode row mirrors the committed default')
      .toBe('default')
    expect(configOption(resumed.configOptions, 'agent_team')?.currentValue,
      'a negotiated fresh root reads Team=false').toBe(false)
    const initialModel = configOption(resumed.configOptions, 'model')?.currentValue
    expect(typeof initialModel === 'string' && initialModel.length > 0, 'the real model row is present').toBe(true)
    const rowOrder = (resumed.configOptions ?? []).map((row: Record<string, any>) => row.id)
    const orderedAllowed = ['model', 'thought_level', 'mode', 'agent_team']
    expect(rowOrder.every((id: string) => orderedAllowed.includes(id)), 'only the documented public rows are present')
      .toBe(true)
    expect(rowOrder.filter((id: string) => id === 'model')).toHaveLength(1)
    expect(rowOrder.indexOf('model'), 'the model row is first').toBe(0)
    expect(rowOrder.indexOf('mode'), 'the mode row precedes the Team row').toBeLessThan(rowOrder.indexOf('agent_team'))

    // ── Legacy set_mode -> durable plan/mode, standard notifications, TUI.
    const planMark = scene.sessionEvents(sessionA)?.length ?? 0
    const planCut = acpMain.updates(sessionA).length
    expect(await acpMain.request(acp.methods.agent.session.setMode, { sessionId: sessionA, modeId: 'plan' }))
      .toEqual({})
    await scene.waitForSessionEvent(sessionA, planMark,
      event => event.type === 'plan/mode' && eventData(event).active === true, 'the official plan/mode true')
    await waitFor('the standard mode/config update',
      () => acpMain.updates(sessionA).slice(planCut).map(entry => entry.update),
      updates => updates.some(update => update.sessionUpdate === 'current_mode_update' && update.currentModeId === 'plan')
        && updates.some(update => update.sessionUpdate === 'config_option_update'
          && configOption(update.configOptions, 'mode')?.currentValue === 'plan'), 120_000)
    await waitForFrame(tuiClient, frame => frame.includes('Plan mode'), 'the shared TUI observes the committed plan mode')

    const planOffMark = scene.sessionEvents(sessionA)?.length ?? 0
    const planOffCut = acpMain.updates(sessionA).length
    await submitTuiLine(tuiClient, '/plan off', 'the TUI /plan off')
    await scene.waitForSessionEvent(sessionA, planOffMark,
      event => event.type === 'plan/mode' && eventData(event).active === false, 'the TUI /plan off commits default')
    await waitFor('the TUI reverse write reaches ACP',
      () => acpMain.updates(sessionA).slice(planOffCut).map(entry => entry.update),
      updates => updates.some(update => update.sessionUpdate === 'current_mode_update'
        && update.currentModeId === 'default')
        && updates.some(update => update.sessionUpdate === 'config_option_update'
          && configOption(update.configOptions, 'mode')?.currentValue === 'default'), 120_000)

    const viaConfigMark = scene.sessionEvents(sessionA)?.length ?? 0
    const viaConfig = await acpMain.request(acp.methods.agent.session.setConfigOption, {
      sessionId: sessionA, configId: 'mode', value: 'plan',
    })
    await scene.waitForSessionEvent(sessionA, viaConfigMark,
      event => event.type === 'plan/mode' && eventData(event).active === true,
      'the mode config write owns its fresh durable plan commit')
    expect(configOption(viaConfig.configOptions, 'mode')?.currentValue, 'the mode config write commits plan').toBe('plan')
    expect(configOption(viaConfig.configOptions, 'model')?.currentValue,
      'the mode reply preserves the known model row').toBe(knownModel)
    expect(configOption(viaConfig.configOptions, 'agent_team')?.currentValue,
      'the mode reply preserves the committed Team row').toBe(false)
    expect(configOption(viaConfig.configOptions, 'model') !== undefined
      && configOption(viaConfig.configOptions, 'agent_team') !== undefined,
    'the mode reply is the complete config list').toBe(true)

    // ── The real exit-plan review reaches exactly one standard Form and the
    //    accepted pre-step commits the approved exit.
    const exitMark = scene.sessionEvents(sessionA)?.length ?? 0
    const exitCut = acpMain.updates(sessionA).length
    // The turn is held by the standard reverse Form; settle it concurrently,
    // then await the SAME original prompt.
    const exitPromptRequest = track(acpMain.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'PR3B_EXIT_PLAN' }],
    }))
    owned.push(exitPromptRequest)
    const form = await acpMain.waitForForm(sessionA,
      request => request.requestedSchema?.properties?.q0 !== undefined, 'the official exit review Form')
    expect(form.message.length, 'the exit review Form is a real reverse request').toBeGreaterThan(0)
    form.settle({ action: 'accept', content: { q0: 'Approve' } })
    const exitPromptOutcome = await exitPromptRequest.pending
    expect(exitPromptOutcome.ok, 'the exit-plan turn settles a real prompt outcome').toBe(true)
    if (!exitPromptOutcome.ok) throw exitPromptOutcome.error
    expect(exitPromptOutcome.value.stopReason, 'the exit-plan turn completes').toBe('end_turn')
    await scene.waitForSessionEvent(sessionA, exitMark,
      event => event.type === 'tool/call' && eventData(event).name === 'exit_plan_mode',
      'the exact official exit_plan_mode tool call')
    await scene.waitForSessionEvent(sessionA, exitMark,
      event => event.type === 'plan/mode' && eventData(event).active === false,
      'the approved pre-step commits the exit')
    await waitFor('the approved exit notifies the fresh default mode and full config',
      () => acpMain.updates(sessionA).slice(exitCut).map(entry => entry.update),
      updates => updates.some(update => update.sessionUpdate === 'current_mode_update'
        && update.currentModeId === 'default')
        && updates.some(update => update.sessionUpdate === 'config_option_update'
          && configOption(update.configOptions, 'mode')?.currentValue === 'default'), 120_000)
    expect(acpMain.formRequests(sessionA), 'exactly one standard Form was required').toHaveLength(1)
    const replan = await acpMain.request(acp.methods.agent.session.setConfigOption, {
      sessionId: sessionA, configId: 'mode', value: 'plan',
    })
    expect(configOption(replan.configOptions, 'mode')?.currentValue, 'the plan re-entry commits').toBe('plan')
    const ordinaryEvidenceCut = readPromptEvidence(hostHandle).length
    const ordinary = await acpMain.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'PR3B_ORDINARY' }],
    })
    expect(ordinary.stopReason, 'the ordinary plan-mode prompt completes').toBe('end_turn')
    const planEvidence = await waitFor('the real provider carries the plan policy',
      () => readPromptEvidence(hostHandle).slice(ordinaryEvidenceCut)
        .find(record => typeof record.userText === 'string' && record.userText.includes('PR3B_ORDINARY')),
      record => record !== undefined, 120_000) as WorkEvent
    expect(planEvidence.planPolicy, 'the real provider system section carries the official plan policy').toBe(true)
    expect(Array.isArray(planEvidence.userTexts)
      && planEvidence.userTexts.some((entry: unknown) => typeof entry === 'string'
        && entry.includes('PR3B_ORDINARY')), 'the evidence belongs to the exact ordinary plan prompt').toBe(true)

    // ── An independent baseline connection has no Team row and cannot write.
    const bCreated = await raw.request(acp.methods.agent.session.new, { cwd: workspaceB, mcpServers: [] })
    const sessionBUnder = String(bCreated.sessionId ?? '')
    expect(sessionBUnder.length, 'the baseline root is real').toBeGreaterThan(0)
    expect(configOption(bCreated.configOptions, 'agent_team'), 'an unnegotiated client has no Team row').toBeUndefined()
    await expectAcpFailure(
      raw.request(acp.methods.agent.session.setConfigOption, {
        sessionId: sessionBUnder, configId: 'agent_team', type: 'boolean', value: true,
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_CONFIG_INVALID_OPTION' },
      'the unnegotiated Team write',
    )
    expect((scene.sessionEvents(sessionBUnder) ?? []).some(event => event.type === 'team/mode'),
      'the unnegotiated refusal appends no Team fact').toBe(false)

    // ── Held official Team flush: the committed true is delivered while the
    //    reply stays pending; the released flush rejection stays indeterminate.
    const teamHold = join(hostHandle.workloadRoot!, 'session-config-team-flush-hold')
    teamHoldPath = teamHold
    const teamModeMark = scene.sessionEvents(sessionA)?.length ?? 0
    const teamFrameCut = acpMain.updates(sessionA).length
    rmSync(teamHold, { force: true })
    await lifecycleAction(hostHandle, 'arm-team-flush-hold', { sessionId: sessionA, release: teamHold },
      'lifecycle-team-flush-hold-armed', 'the official Team flush hold')
    await lifecycleAction(hostHandle, 'arm-team-flush-failure', { sessionId: sessionA },
      'lifecycle-team-flush-failure-armed', 'the official Team flush failure')
    const teamRequest = track(acpMain.request(acp.methods.agent.session.setConfigOption, {
      sessionId: sessionA, configId: 'agent_team', type: 'boolean', value: true,
    }))
    owned.push(teamRequest)
    const teamHeld = await waitFor('the official Team flush is held',
      () => workEvents(hostHandle).find(event => event.kind === 'lifecycle-team-flush-held'
        && event.sessionId === sessionA), record => record !== undefined, 120_000) as WorkEvent
    expect(teamHeld.release, 'the held record names the exact release path').toBe(teamHold)
    await scene.waitForSessionEvent(sessionA, teamModeMark,
      event => event.type === 'team/mode' && eventData(event).enabled === true, 'the durable Team=true append')
    await waitFor('the committed Team=true full update while the reply is pending',
      () => acpMain.updates(sessionA).slice(teamFrameCut).map(entry => entry.update),
      updates => updates.some(update => update.sessionUpdate === 'config_option_update'
        && configOption(update.configOptions, 'agent_team')?.currentValue === true), 120_000)
    expect(teamRequest.settled(), 'the ACP reply cannot settle while the official flush is held').toBe(false)
    const busyMode = await expectAcpFailure(
      acpMain.request(acp.methods.agent.session.setConfigOption, {
        sessionId: sessionA, configId: 'mode', value: 'default',
      }),
      { rpcCode: -32046, dataCode: 'LOCAL_ACP_CONFIG_VIEW_BUSY' },
      'the overlapping policy write while held',
    )
    expect(busyMode.data?.code).toBe('LOCAL_ACP_CONFIG_VIEW_BUSY')
    const busyPromptMark = scene.sessionEvents(sessionA)?.length ?? 0
    await expectAcpFailure(
      acpMain.request(acp.methods.agent.session.prompt, {
        sessionId: sessionA,
        prompt: [{ type: 'text', text: 'PR3B_PROMPT_WHILE_HELD' }],
      }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_PROMPT_IN_FLIGHT' },
      'the prompt while the policy terminal is held',
    )
    expect((scene.sessionEvents(sessionA) ?? []).slice(busyPromptMark)
      .some(event => event.type === 'user/message' || event.type === 'agent/inbox/spliced'),
    'the refused prompt inserts no inbox message').toBe(false)
    const bPrompt = await raw.request(acp.methods.agent.session.prompt, {
      sessionId: sessionBUnder,
      prompt: [{ type: 'text', text: 'PR3B_B_WHILE_HELD' }],
    })
    expect(bPrompt.stopReason, 'the independent baseline Session keeps working while A is held').toBe('end_turn')

    const closeRequest = track(acpMain.request(acp.methods.agent.session.close, { sessionId: sessionA }))
    owned.push(closeRequest)
    const closeBarrier = await acpMain.request(acp.methods.agent.session.list, {})
    expect(closeBarrier.sessions, 'the close handler was entered before the later list response').toBeDefined()
    const otherOpened = await openRawView(scene, hostHandle, 'session-config-other', {})
    const otherView = otherOpened.view
    const otherCarrier = otherOpened.carrier
    extraViews.push(otherView)
    extraCarriers.push(otherCarrier)
    await expectAcpFailure(
      otherView.request(acp.methods.agent.session.resume, { sessionId: sessionA, cwd: workspaceA }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_VIEW_ALREADY_ATTACHED' },
      'another connection cannot steal the held A View',
    )
    expect(closeRequest.settled(), 'the close remains pending while the official flush is held').toBe(false)
    releaseFile(teamHold)
    await waitFor('the released Team flush failure actually hit',
      () => workEvents(hostHandle).find(event => event.kind === 'lifecycle-team-flush-failure-hit'
        && event.sessionId === sessionA), record => record !== undefined, 120_000)
    const teamOutcome = await teamRequest.pending
    expect(teamOutcome.ok, 'the released rejection is a real failure').toBe(false)
    if (teamOutcome.ok) throw new Error('the indeterminate Team write unexpectedly succeeded')
    expect((teamOutcome.error as AcpFailure).data?.code, 'the released rejection stays indeterminate')
      .toBe('LOCAL_ACP_CONFIG_WRITE_INDETERMINATE')
    const closeOutcome = await closeRequest.pending
    expect(closeOutcome.ok, 'the close settles after the raw terminal').toBe(true)
    if (!closeOutcome.ok) throw closeOutcome.error
    expect(closeOutcome.value, 'the close returns the standard empty detach').toEqual({})
    expect((scene.sessionEvents(sessionA) ?? []).some(event => event.type === 'team/mode'
      && eventData(event).enabled === true), 'the durable Team=true is never rolled back').toBe(true)
    const reattached = await acpMain.request(acp.methods.agent.session.resume, { sessionId: sessionA, cwd: workspaceA })
    expect(configOption(reattached.configOptions, 'agent_team')?.currentValue,
      'the same connection reads the committed Team=true').toBe(true)
    const recoveryPrompt = await acpMain.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA,
      prompt: [{ type: 'text', text: 'f1 healthy after indeterminate team' }],
    })
    expect(recoveryPrompt.stopReason, 'the reattached View serves a healthy ordinary prompt').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, 0, 'f1 healthy after indeterminate team', 'team recovery turn')
    await releaseExtra(otherView, otherCarrier)

    // ── The real TUI /model Team row turns the committed boolean off; the
    //    full ACP list follows and a later normal Team=true write succeeds.
    await submitTuiLine(tuiClient, '/model', 'the TUI /model picker')
    await waitForFrame(tuiClient, frame => frame.includes('Agent Team'), 'the TUI opens the Agent Team row')
    let teamFocused = false
    for (let tab = 0; tab < 6 && !teamFocused; tab += 1) {
      await tuiClient.press('Tab')
      try {
        await waitForFrame(tuiClient, frame => frame.includes('[On]'),
          'the TUI focuses the Agent Team row and paints its committed On state', 5_000)
        teamFocused = true
      } catch { /* the next bounded Tab moves the focus */ }
    }
    expect(teamFocused, 'the TUI focused the real Agent Team row with its committed On state').toBe(true)
    const teamOffMark = scene.sessionEvents(sessionA)?.length ?? 0
    const teamOffCut = acpMain.updates(sessionA).length
    await tuiClient.press('Enter')
    await waitForFrame(tuiClient, frame => frame.includes('Team collaboration will be disabled'),
      'the official Team disable confirmation is painted')
    await tuiClient.press('Tab')
    await tuiClient.press('Enter')
    await scene.waitForSessionEvent(sessionA, teamOffMark,
      event => event.type === 'team/mode' && eventData(event).enabled === false,
      'the TUI confirmation commits the official Team off')
    await waitFor('the TUI Team off reaches a fresh ACP full list',
      () => acpMain.updates(sessionA).slice(teamOffCut).map(entry => entry.update),
      updates => updates.some(update => update.sessionUpdate === 'config_option_update'
        && configOption(update.configOptions, 'agent_team')?.currentValue === false), 120_000)
    const teamOffUpdate = acpMain.updates(sessionA).slice(teamOffCut).map(entry => entry.update)
      .find(update => update.sessionUpdate === 'config_option_update'
        && configOption(update.configOptions, 'agent_team')?.currentValue === false)
    if (teamOffUpdate === undefined) throw new Error('the fresh Team-off full list is missing')
    expect(configOption(teamOffUpdate.configOptions, 'model')?.currentValue,
      'the TUI Team off full list preserves the known model row').toBe(knownModel)
    expect(configOption(teamOffUpdate.configOptions, 'mode')?.currentValue,
      'the TUI Team off full list preserves the plan row').toBe('plan')
    await waitForFrame(tuiClient, frame => frame.includes('[Off]'), 'the TUI reads the official Team off projection')
    await closeModelPicker(tuiClient, 'the session-config /model picker')
    const teamOnMark = scene.sessionEvents(sessionA)?.length ?? 0
    const teamOnCut = acpMain.updates(sessionA).length
    const teamOn = await acpMain.request(acp.methods.agent.session.setConfigOption, {
      sessionId: sessionA, configId: 'agent_team', type: 'boolean', value: true,
    })
    expect(configOption(teamOn.configOptions, 'agent_team')?.currentValue,
      'a normal ACP Team=true write commits and reads back').toBe(true)
    expect(configOption(teamOn.configOptions, 'model')?.currentValue,
      'the normal Team=true reply preserves the known model row').toBe(knownModel)
    expect(configOption(teamOn.configOptions, 'mode')?.currentValue,
      'the normal Team=true reply preserves the plan row').toBe('plan')
    await scene.waitForSessionEvent(sessionA, teamOnMark,
      event => event.type === 'team/mode' && eventData(event).enabled === true,
      'the normal ACP Team=true appends its own durable fact')
    await waitFor('the normal ACP Team=true delivers a fresh full update',
      () => acpMain.updates(sessionA).slice(teamOnCut).map(entry => entry.update),
      updates => updates.some(update => update.sessionUpdate === 'config_option_update'
        && configOption(update.configOptions, 'agent_team')?.currentValue === true), 120_000)
    const teamOnUpdate = acpMain.updates(sessionA).slice(teamOnCut).map(entry => entry.update)
      .find(update => update.sessionUpdate === 'config_option_update'
        && configOption(update.configOptions, 'agent_team')?.currentValue === true)
    if (teamOnUpdate === undefined) throw new Error('the fresh Team-on full update is missing')
    expect(configOption(teamOnUpdate.configOptions, 'model')?.currentValue,
      'the normal Team=true full update preserves the known model row').toBe(knownModel)
    expect(configOption(teamOnUpdate.configOptions, 'mode')?.currentValue,
      'the normal Team=true full update preserves the plan row').toBe('plan')

    // ── Model and real reasoning effort stay Session-only and complete.
    const routes = modelRouteValues(reattached.configOptions)
    expect(routes, 'the real extra route is selectable').toContain(modelValue(EXTRA_MODEL))
    const defaultRoute = configOption(reattached.configOptions, 'model')?.currentValue
    expect(typeof defaultRoute === 'string' && defaultRoute.length > 0, 'the real root default route is defined').toBe(true)
    const modelMark = scene.sessionEvents(sessionA)?.length ?? 0
    const modelReply = await acpMain.request(acp.methods.agent.session.setConfigOption, {
      sessionId: sessionA, configId: 'model', value: modelValue(EXTRA_MODEL),
    })
    expect(configOption(modelReply.configOptions, 'model')?.currentValue, 'the model write commits the extra route')
      .toBe(modelValue(EXTRA_MODEL))
    expect(configOption(modelReply.configOptions, 'mode')?.currentValue, 'the model reply keeps the plan row').toBe('plan')
    expect(configOption(modelReply.configOptions, 'agent_team')?.currentValue, 'the model reply keeps the Team row').toBe(true)
    await scene.waitForSessionEvent(sessionA, modelMark,
      event => event.type === 'model/selection' && eventData(event).provider === MODEL_PROVIDER
        && eventData(event).model === EXTRA_MODEL, 'the official Session model selection')
    const thought = configOption(modelReply.configOptions, 'thought_level')
    expect(thought, 'the real extra route exposes its reasoning row').toBeDefined()
    const targetEffort = JSON.stringify(['effort', 'high'])
    expect(optionValues(thought), 'the documented high effort is selectable').toContain(targetEffort)
    const effortMark = scene.sessionEvents(sessionA)?.length ?? 0
    const effortReply = await acpMain.request(acp.methods.agent.session.setConfigOption, {
      sessionId: sessionA, configId: 'thought_level', value: targetEffort,
    })
    expect(configOption(effortReply.configOptions, 'thought_level')?.currentValue, 'the effort write commits')
      .toBe(targetEffort)
    expect(configOption(effortReply.configOptions, 'model')?.currentValue).toBe(modelValue(EXTRA_MODEL))
    expect(configOption(effortReply.configOptions, 'mode')?.currentValue).toBe('plan')
    expect(configOption(effortReply.configOptions, 'agent_team')?.currentValue).toBe(true)
    const effortEvent = await scene.waitForSessionEvent(sessionA, effortMark,
      event => event.type === 'model/selection' && eventData(event).provider === MODEL_PROVIDER
        && eventData(event).model === EXTRA_MODEL && eventData(event).reasoningEffort === 'high',
      'the exact official reasoning-effort selection')
    expect(eventData(effortEvent).reasoningEffort).toBe('high')
    await waitFor('the latest full config carries the committed effort',
      () => acpMain.updates(sessionA).map(entry => entry.update)
        .filter(update => update.sessionUpdate === 'config_option_update').at(-1),
      update => update !== undefined
        && configOption(update.configOptions, 'thought_level')?.currentValue === targetEffort
        && configOption(update.configOptions, 'mode')?.currentValue === 'plan'
        && configOption(update.configOptions, 'agent_team')?.currentValue === true, 120_000)
    const freshRoot = await acpMain.request(acp.methods.agent.session.new, { cwd: workspaceB, mcpServers: [] })
    const freshRootValue = configOption(freshRoot.configOptions, 'model')?.currentValue
    expect(freshRootValue, 'an ACP model write never changes the profile default').toBe(defaultRoute)
    await acpMain.request(acp.methods.agent.session.close, { sessionId: String(freshRoot.sessionId) })

    // ── Blank preset: /new allocates a real root; the official minimal preset
    //    removes the mode authority while keeping the model row.
    const knownSessions = new Set((await acpMain.request(acp.methods.agent.session.list, {})).sessions
      .map((row: Record<string, any>) => row.sessionId))
    await submitTuiLine(tuiClient, '/new', 'the TUI /new')
    const minimalId = await waitFor('the TUI /new allocates a real root Session',
      async () => {
        const rows = (await acpMain.request(acp.methods.agent.session.list, {})).sessions
        return rows.map((row: Record<string, any>) => row.sessionId).find((id: string) => !knownSessions.has(id))
      }, id => typeof id === 'string' && id !== sessionA, 120_000)
    await scene.waitForHostSessionHeader(minimalId, 'the new blank root header')
    await tuiClient.waitForSurfaceStatus(record => record.sessionOpen === true && record.openSessionId === minimalId,
      'the TUI mounted the newly allocated blank root')
    const minimalStandard = await acpMain.request(acp.methods.agent.session.resume, { sessionId: minimalId, cwd: workspaceA })
    expect(minimalStandard.modes !== undefined, 'the blank root first exposes its standard modes').toBe(true)
    expect(configOption(minimalStandard.configOptions, 'mode') !== undefined,
      'the blank root first exposes the standard mode row').toBe(true)
    expect(configOption(minimalStandard.configOptions, 'model') !== undefined, 'the blank root exposes its model row')
      .toBe(true)
    const presetMark = scene.sessionEvents(minimalId)?.length ?? 0
    const minimalFrameCut = acpMain.updates(minimalId).length
    await submitTuiLine(tuiClient, '/preset minimal', 'the TUI /preset minimal')
    await scene.waitForSessionEvent(minimalId, presetMark,
      event => event.type === 'agent-preset/selected' && eventData(event).agentPreset === 'minimal',
      'the official minimal preset selection')
    await waitFor('the live complete config removes the mode row',
      () => acpMain.updates(minimalId).slice(minimalFrameCut).map(entry => entry.update)
        .filter(update => update.sessionUpdate === 'config_option_update'),
      updates => updates.some(update => configOption(update.configOptions, 'mode') === undefined
        && configOption(update.configOptions, 'model') !== undefined), 120_000)
    const minimalModeMark = scene.sessionEvents(minimalId)?.length ?? 0
    await expectAcpFailure(
      acpMain.request(acp.methods.agent.session.setConfigOption, {
        sessionId: minimalId, configId: 'mode', value: 'plan',
      }),
      { rpcCode: -32042, dataCode: 'LOCAL_ACP_CONFIG_UNAVAILABLE' },
      'the minimal mode config write',
    )
    expect((scene.sessionEvents(minimalId) ?? []).slice(minimalModeMark).some(event => event.type === 'plan/mode'),
      'the refused minimal mode write appends no plan/mode fact').toBe(false)
    expect(await acpMain.request(acp.methods.agent.session.close, { sessionId: minimalId }),
      'the minimal View detaches').toEqual({})
    const minimalReload = await acpMain.request(acp.methods.agent.session.resume, { sessionId: minimalId, cwd: workspaceA })
    expect(minimalReload.modes, 'the minimal preset keeps no legacy modes').toBeUndefined()
    expect(configOption(minimalReload.configOptions, 'mode'), 'the minimal preset keeps no mode row').toBeUndefined()
    expect(configOption(minimalReload.configOptions, 'model') !== undefined,
      'the minimal preset keeps its model row').toBe(true)
    await expectAcpFailure(
      acpMain.request(acp.methods.agent.session.setMode, { sessionId: minimalId, modeId: 'plan' }),
      { rpcCode: -32602, dataCode: 'LOCAL_ACP_CONFIG_INVALID_OPTION' },
      'the reattached minimal legacy mode write',
    )
    await acpMain.request(acp.methods.agent.session.close, { sessionId: minimalId })
    const freshAfterMinimal = await acpMain.request(acp.methods.agent.session.new, { cwd: workspaceB, mcpServers: [] })
    expect(configOption(freshAfterMinimal.configOptions, 'mode')?.currentValue,
      'a fresh standard root still exposes its mode row').toBe('default')
    await acpMain.request(acp.methods.agent.session.close, { sessionId: String(freshAfterMinimal.sessionId) })

    // ── The committed A facts are the final A state and survive a cold Host.
    expect((scene.sessionEvents(sessionA) ?? []).some(event => event.type === 'plan/mode'
      && eventData(event).active === true), 'A keeps its committed plan mode').toBe(true)
    expect((scene.sessionEvents(sessionA) ?? []).some(event => event.type === 'team/mode'
      && eventData(event).enabled === true), 'A keeps its committed Team=true').toBe(true)
    expect((scene.sessionEvents(sessionA) ?? []).some(event => event.type === 'model/selection'
      && eventData(event).model === EXTRA_MODEL && eventData(event).reasoningEffort === 'high'),
    'A keeps its committed model/effort selection').toBe(true)

    // Warm load on a fresh connection before the restart.
    await acpMain.request(acp.methods.agent.session.close, { sessionId: sessionA })
    const warmOpened = await openRawView(scene, hostHandle, 'session-config-warm-loader', {
      session: { configOptions: { boolean: {} } },
    })
    extraViews.push(warmOpened.view)
    extraCarriers.push(warmOpened.carrier)
    const warmLoad = await warmOpened.view.request(acp.methods.agent.session.load, {
      sessionId: sessionA, cwd: workspaceA, mcpServers: [],
    })
    expect(warmLoad.modes?.currentModeId, 'the warm load returns the committed legacy mode').toBe('plan')
    expect(configOption(warmLoad.configOptions, 'mode')?.currentValue).toBe('plan')
    expect(configOption(warmLoad.configOptions, 'agent_team')?.currentValue).toBe(true)
    expect(configOption(warmLoad.configOptions, 'model')?.currentValue).toBe(modelValue(EXTRA_MODEL))
    expect(configOption(warmLoad.configOptions, 'thought_level')?.currentValue).toBe(targetEffort)
    expect(warmLoad.configOptions, 'the warm load response carries the complete current config').toBeDefined()
    const warmKnownUser = (scene.sessionEvents(sessionA) ?? [])
      .find(event => event.type === 'user/message' && userText(event) === 'f1 seeded root')
    if (warmKnownUser === undefined) throw new Error('the seeded root user message is missing')
    const warmKnownId = String(eventData(warmKnownUser).id)
    const warmReplay = warmOpened.view.updates(sessionA).map(entry => entry.update)
    const warmKnownText = warmReplay.filter(update => update.sessionUpdate === 'user_message_chunk'
      && update.messageId === warmKnownId)
      .map(update => String(update.content?.text ?? '')).join('')
    expect(warmKnownText, 'the warm load replays the known canonical human message, not another resume').toBe('f1 seeded root')
    await warmOpened.view.request(acp.methods.agent.session.close, { sessionId: sessionA })
    await releaseExtra(warmOpened.view, warmOpened.carrier)

    // Stop the old Host after every client/peer is closed.
    await raw.request(acp.methods.agent.session.close, { sessionId: sessionBUnder })
    await raw.close()
    await rawCarrier.close()
    raw = undefined
    rawCarrier = undefined
    await keepAndDisconnect(tuiClient, 'the session-config TUI')
    tui = undefined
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
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(hostHandle)
    host = undefined

    // ── Genuine cold Host: the same profile, new identity, exact committed
    //    plan/Team/model/effort through the official resume fold.
    const coldHost = await scene.startHost({ scenario: 'acp-session-config' })
    host = coldHost
    const coldIdentity = hostIdentity(await scene.hostStatus(coldHost))
    expect(coldIdentity.hostPid, 'the cold read runs on a new Host process').not.toBe(identityBefore.hostPid)
    expect(coldIdentity.instanceId, 'the cold read runs on a new Host instance').not.toBe(identityBefore.instanceId)
    expect(coldIdentity.scopeId, 'the cold Host keeps the profile scope').toBe(identityBefore.scopeId)
    peer = await enableAcp(scene)
    const coldOpened = await openRawView(scene, coldHost, 'session-config-cold', {
      session: { configOptions: { boolean: {} } },
    })
    extraViews.push(coldOpened.view)
    extraCarriers.push(coldOpened.carrier)
    const coldResume = await coldOpened.view.request(acp.methods.agent.session.resume, {
      sessionId: sessionA, cwd: workspaceA,
    })
    expect(coldResume.modes?.currentModeId, 'the cold fold reads the committed plan mode').toBe('plan')
    expect(configOption(coldResume.configOptions, 'mode')?.currentValue).toBe('plan')
    expect(configOption(coldResume.configOptions, 'agent_team')?.currentValue).toBe(true)
    expect(configOption(coldResume.configOptions, 'model')?.currentValue).toBe(modelValue(EXTRA_MODEL))
    expect(configOption(coldResume.configOptions, 'thought_level')?.currentValue).toBe(targetEffort)
    expect(coldOpened.view.updates(sessionA)
      .map(entry => entry.update)
      .filter(update => update.sessionUpdate === 'user_message_chunk' || update.sessionUpdate === 'agent_message_chunk'),
    'the cold resume replays no conversation history').toEqual([])
    const coldPromptText = 'f1 cold healthy prompt'
    const coldPrompt = await coldOpened.view.request(acp.methods.agent.session.prompt, {
      sessionId: sessionA, prompt: [{ type: 'text', text: coldPromptText }],
    })
    expect(coldPrompt.stopReason, 'the cold View serves a real ordinary prompt').toBe('end_turn')
    await waitForPromptTurn(scene, sessionA, 0, coldPromptText, 'the cold session-config turn')
    await coldOpened.view.request(acp.methods.agent.session.close, { sessionId: sessionA })
    await releaseExtra(coldOpened.view, coldOpened.carrier)
    expect(hostIdentity(await scene.hostStatus(coldHost)), 'the cold Host identity stays stable').toEqual(coldIdentity)
    await scene.finishEntry(peer)
    peer = undefined
    await scene.stopHost(coldHost)
    host = undefined
  } catch (error) {
    primaryError = error
  } finally {
    // Release every armed owned hold and settle pending reverse requests before
    // joining requests that depend on them.
    if (teamHoldPath !== undefined) {
      try { releaseFile(teamHoldPath) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const form of main?.formRequests() ?? []) {
      if (form.settled) continue
      try { form.settle({ action: 'cancel' }) } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const permission of main?.permissionRequests() ?? []) {
      if (permission.settled) continue
      try { permission.settle('cancelled') } catch (error) { cleanupErrors.push(asError(error)) }
    }
    for (const tracked of owned) {
      if (tracked.settled()) continue
      try {
        const outcome = await tracked.pending
        if (!outcome.ok) cleanupErrors.push(asError(outcome.error))
      } catch (error) { cleanupErrors.push(asError(error)) }
    }
    try {
      if (tui !== undefined) {
        await keepAndDisconnect(tui, 'the session-config TUI cleanup')
        tui = undefined
      }
    } catch (error) {
      cleanupErrors.push(asError(error))
      try { await tui?.close() } catch (closeError) { cleanupErrors.push(asError(closeError)) }
    }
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
    primaryError === undefined ? 'ACP session config case cleanup failed' : 'ACP session config case and cleanup failed',
  )
})
