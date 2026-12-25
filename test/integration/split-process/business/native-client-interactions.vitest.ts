/**
 * Installed-package split-process proof for Native Client live interaction
 * query/respond (X1-L).
 *
 * REAL: the packed `@xmoon76/dsh-pi-tui/native-client` entry, independent OS
 * client processes over the real `local/3` Host, real forwarded Question and
 * Approval waterfalls, durable Host settlement and the real callback mode.
 * ABSENT: a physical terminal, mocked Gateway or forged ACK.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SessionEvent,
} from '../../../support/split-process-fixture.ts'
import type {
  NativeAttachOptions,
  NativeClient,
  NativeInteractionRef,
  NativeSession,
} from '../../../../src/app/remote-process/native-client.ts'

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  readC1WorkEvents(root: string): Record<string, any>[]
  waitForC1WorkEvent(
    root: string,
    predicate: (event: Record<string, any>) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<Record<string, any>>
}

function preserveNativeEnvironment(): () => void {
  const saved = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  return () => {
    if (saved.HOME === undefined) delete process.env.HOME
    else process.env.HOME = saved.HOME
    if (saved.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.DSH_HOME
    if (saved.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = saved.SPLIT_PROCESS_DSH_ANCHOR
  }
}

function installEnv(scene: SplitProcessScene): void {
  process.env.HOME = scene.installation.base.env.HOME
  process.env.DSH_HOME = scene.installation.dshHome
  process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
}

function installedNativeEntry(scene: SplitProcessScene): string {
  const profileRequire = createRequire(join(scene.installation.profileDir, 'package.json'))
  const entry = profileRequire.resolve('@xmoon76/dsh-pi-tui/native-client')
  expect(existsSync(entry), `installed bare Native entry is absent: ${entry}`).toBe(true)
  return entry
}

function resultSummary(result: { readonly kind: string; readonly code?: string }): string {
  return JSON.stringify({ kind: result.kind, ...result.code === undefined ? {} : { code: result.code } })
}

async function waitFor<T>(
  label: string,
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 120_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (Date.now() >= deadline) throw new Error(`${label}: timed out after ${String(timeoutMs)}ms`)
    await sleep(25)
  }
}

function sessionEvents(scene: SplitProcessScene, sessionId: string): SessionEvent[] {
  return scene.sessionEvents(sessionId) ?? []
}

async function workEvent(
  host: SplitProcessHostHandle,
  predicate: (event: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  return await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!, predicate, label, timeoutMs)
}

function workEvents(host: SplitProcessHostHandle): Record<string, any>[] {
  return fixtureHelpers.readC1WorkEvents(host.workloadRoot!)
}

interface ChildOutcome {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly messages: Record<string, any>[]
  readonly stderr: string
}

async function runNativeChild(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  script: string,
  extraEnv: Record<string, string>,
  timeoutMs = 300_000,
): Promise<ChildOutcome> {
  const messages: Record<string, any>[] = []
  let stderr = ''
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    env: {
      ...process.env,
      HOME: scene.installation.base.env.HOME,
      DSH_HOME: scene.installation.dshHome,
      SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
      X1L_NATIVE_ENTRY: pathToFileURL(installedNativeEntry(scene)).href,
      X1L_ANCHOR: scene.installation.anchor,
      X1L_SCOPE: scene.scope.scopeId,
      X1L_INSTANCE: host.ready.localHost.instanceId,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  assert(child.stderr !== null)
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  child.on('message', message => { messages.push(message as Record<string, any>) })
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`native child timed out after ${String(timeoutMs)}ms: ${stderr}`))
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
  return { ...exit, messages, stderr }
}

function expectChildOk(outcome: ChildOutcome, label: string): void {
  const error = outcome.messages.find(message => message.type === 'error')
  expect(error, `${label}: ${outcome.stderr}`).toBeUndefined()
  expect({ code: outcome.code, signal: outcome.signal }, `${label}: ${outcome.stderr}`).toEqual({ code: 0, signal: null })
}

function messageOf(outcome: ChildOutcome, type: string, label: string): Record<string, any> {
  const message = outcome.messages.find(candidate => candidate.type === type)
  assert(message !== undefined, `${label}: missing IPC message ${type}; stderr=${outcome.stderr}`)
  return message
}

test('installed live-query children observe the same eventId across processes, answer and settle the Host', { timeout: 900_000 }, async () => {
  const scene = await createSplitProcessScene()
  const restoreEnv = preserveNativeEnvironment()
  let host: SplitProcessHostHandle | undefined
  let client: NativeClient | undefined
  try {
    installEnv(scene)
    const workspace = join(scene.workDir, 'x1l-question-workspace')
    mkdirSync(workspace, { recursive: true, mode: 0o700 })

    // ---- Host: keyless Question, A observes and exits without answering ----
    host = await scene.startHost({ scenario: 'question' })
    const childA = await runNativeChild(scene, host, `
      const { attachNativeClient } = await import(process.env.X1L_NATIVE_ENTRY)
      try {
        const client = await attachNativeClient({
          dshAnchor: process.env.X1L_ANCHOR,
          profile: 'pi-tui',
          expectedScopeId: process.env.X1L_SCOPE,
          expectedInstanceId: process.env.X1L_INSTANCE,
          interactionMode: 'live-query',
        })
        try {
          const workspace = await client.createWorkspace(process.env.X1L_WORKSPACE)
          if (workspace.kind !== 'committed') throw new Error('workspace: ' + workspace.kind)
          const workspaceId = workspace.value.workspace.workspaceId
          const createdTarget = await client.createSession({ workspaceId, agentPreset: 'standard' })
          if (createdTarget.kind !== 'committed') throw new Error('create target: ' + createdTarget.kind)
          const createdOther = await client.createSession({ workspaceId, agentPreset: 'standard' })
          if (createdOther.kind !== 'committed') throw new Error('create other: ' + createdOther.kind)
          const target = await client.openSession(createdTarget.value.sessionId)
          if (target.kind !== 'ok') throw new Error('open target: ' + target.kind)
          const other = await client.openSession(createdOther.value.sessionId)
          if (other.kind !== 'ok') throw new Error('open other: ' + other.kind)
          const targetPrompt = await target.value.prompt({ content: [{ type: 'text', text: 'interaction keyless question target' }] })
          if (targetPrompt.kind !== 'accepted') throw new Error('target prompt: ' + targetPrompt.kind)
          const otherPrompt = await other.value.prompt({ content: [{ type: 'text', text: 'interaction keyless question other' }] })
          if (otherPrompt.kind !== 'accepted') throw new Error('other prompt: ' + otherPrompt.kind)
          const targetSnapshot = await target.value.readPendingInteractions({ waitMs: 120000 })
          if (targetSnapshot.kind !== 'ok') throw new Error('target snapshot: ' + targetSnapshot.kind)
          const otherSnapshot = await other.value.readPendingInteractions({ waitMs: 120000 })
          if (otherSnapshot.kind !== 'ok') throw new Error('other snapshot: ' + otherSnapshot.kind)
          process.send?.({ type: 'observed', target: targetSnapshot.value, other: otherSnapshot.value })
          await target.value.close()
          await other.value.close()
          await client.close()
        } finally {
          await client.close()
        }
      } catch (error) {
        process.send?.({ type: 'error', message: String(error && error.stack || error) })
        process.exitCode = 1
      }
    `, { X1L_WORKSPACE: workspace })
    expectChildOk(childA, 'child A')
    const observedA = messageOf(childA, 'observed', 'child A')
    const targetSnapshotA = observedA.target as { completeness: string; interactions: any[] }
    const otherSnapshotA = observedA.other as { completeness: string; interactions: any[] }
    expect(targetSnapshotA.completeness).toBe('observed-only')
    expect(otherSnapshotA.completeness).toBe('observed-only')
    expect(targetSnapshotA.interactions).toHaveLength(1)
    expect(otherSnapshotA.interactions).toHaveLength(1)
    const targetRefA = targetSnapshotA.interactions[0].ref as NativeInteractionRef
    const otherRefA = otherSnapshotA.interactions[0].ref as NativeInteractionRef
    expect(targetRefA.kind).toBe('question')
    expect(otherRefA.kind).toBe('question')
    expect(targetRefA.eventId).not.toBe(otherRefA.eventId)
    expect(targetRefA.callId).toBeUndefined()
    expect('clientId' in targetRefA).toBe(false)
    expect(JSON.stringify(targetRefA)).not.toContain('client')
    expect(targetRefA.scopeId).toBe(scene.scope.scopeId)
    expect(targetRefA.instanceId).toBe(host.ready.localHost.instanceId)
    const targetSessionId = targetRefA.sessionId
    const otherSessionId = otherRefA.sessionId
    expect(targetSessionId).not.toBe(otherSessionId)

    const targetHostRequest = await workEvent(host,
      event => event.kind === 'question-request' && event.sessionId === targetSessionId,
      'keyless target Host question-request')
    expect(targetHostRequest.callId, 'the Host request is keyless').toBeUndefined()
    expect(targetHostRequest.timed).toBe(false)
    const otherHostRequest = await workEvent(host,
      event => event.kind === 'question-request' && event.sessionId === otherSessionId,
      'keyless other Host question-request')
    expect(otherHostRequest.callId).toBeUndefined()

    // A exited cleanly WITHOUT answering or calling next: both Host requests
    // remain pending.
    expect(workEvents(host).some(event => event.kind === 'question-settled'
      && (event.sessionId === targetSessionId || event.sessionId === otherSessionId))).toBe(false)

    // ---- Fresh Process B: exact same eventId, wrong UUID, target-only respond ----
    const childB = await runNativeChild(scene, host, `
      const { attachNativeClient } = await import(process.env.X1L_NATIVE_ENTRY)
      try {
        const client = await attachNativeClient({
          dshAnchor: process.env.X1L_ANCHOR,
          profile: 'pi-tui',
          expectedScopeId: process.env.X1L_SCOPE,
          expectedInstanceId: process.env.X1L_INSTANCE,
          interactionMode: 'live-query',
        })
        try {
          const opened = await client.openSession(process.env.X1L_SESSION)
          if (opened.kind !== 'ok') throw new Error('open target: ' + opened.kind)
          const snapshot = await opened.value.readPendingInteractions({ waitMs: 120000 })
          if (snapshot.kind !== 'ok') throw new Error('snapshot: ' + snapshot.kind)
          process.send?.({ type: 'snapshot', value: snapshot.value })
          const items = snapshot.value.interactions
          if (items.length !== 1) throw new Error('expected exactly one target interaction, got ' + items.length)
          const observed = items[0]
          const ref = observed.ref
          if (ref.kind !== 'question') throw new Error('unexpected kind: ' + ref.kind)
          if (ref.eventId !== process.env.X1L_EVENT_ID) throw new Error('eventId mismatch: ' + ref.eventId)
          for (const key of ['clientId', 'cookie', 'Cookie', 'agent', 'agentId']) {
            if (key in ref) throw new Error('private key leaked in ref: ' + key)
          }
          const question = observed.questions[0]
          const answer = { answers: [{ id: question.id, selected: ['Proceed'] }] }
          const wrong = await opened.value.answerQuestion({ ...ref, eventId: crypto.randomUUID() }, answer)
          if (wrong.kind !== 'not-observed') throw new Error('wrong uuid: ' + JSON.stringify(wrong))
          const responded = await opened.value.answerQuestion(ref, answer)
          if (responded.kind !== 'acknowledged-unconfirmed' || responded.eventId !== ref.eventId) {
            throw new Error('respond: ' + JSON.stringify(responded))
          }
          process.send?.({ type: 'responded', wrong: wrong.kind, result: responded, keyless: ref.callId === undefined })
          await opened.value.close()
          await client.close()
        } finally {
          await client.close()
        }
      } catch (error) {
        process.send?.({ type: 'error', message: String(error && error.stack || error) })
        process.exitCode = 1
      }
    `, { X1L_SESSION: targetSessionId, X1L_EVENT_ID: targetRefA.eventId })
    expectChildOk(childB, 'child B')
    const snapshotB = messageOf(childB, 'snapshot', 'child B').value as { completeness: string; interactions: any[] }
    expect(snapshotB.completeness).toBe('observed-only')
    expect(snapshotB.interactions).toHaveLength(1)
    expect(snapshotB.interactions[0].ref.eventId).toBe(targetRefA.eventId)
    expect(snapshotB.interactions[0].ref.sessionId).toBe(targetSessionId)
    const respondedB = messageOf(childB, 'responded', 'child B')
    expect(respondedB.wrong).toBe('not-observed')
    expect(respondedB.result).toEqual({ kind: 'acknowledged-unconfirmed', eventId: targetRefA.eventId })
    expect(respondedB.keyless).toBe(true)

    // Host durable settlement: the exact answered Proceed reached the tool.
    const settled = await workEvent(host,
      event => event.kind === 'question-settled' && event.sessionId === targetSessionId,
      'target Host question-settled')
    expect(settled.answers?.[0]?.selected?.[0]).toBe('Proceed')
    const call = await scene.waitForSessionEvent(targetSessionId, 0,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'target question tool/call')
    const toolResult = await scene.waitForSessionEvent(targetSessionId, 0,
      event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data?.callId,
      'target question tool/result')
    expect(toolResult.data?.message?.isError).not.toBe(true)
    await scene.waitForSessionEvent(targetSessionId, 0,
      event => event.type === 'turn/end',
      'target question turn/end')

    // The non-target interaction was never resolved by Process B.
    expect(workEvents(host).some(event => event.kind === 'question-settled' && event.sessionId === otherSessionId)).toBe(false)

    // ---- Callback mode remains the default and still answers the pending non-target ----
    installEnv(scene)
    const nativeModule = await import(pathToFileURL(installedNativeEntry(scene)).href) as {
      attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
    }
    const callbackAnswers: Array<{ readonly sessionId: string; readonly question: string }> = []
    client = await nativeModule.attachNativeClient({
      dshAnchor: scene.installation.anchor,
      profile: 'pi-tui',
      expectedScopeId: scene.scope.scopeId,
      expectedInstanceId: host.ready.localHost.instanceId,
      onQuestion: async request => {
        callbackAnswers.push({ sessionId: request.sessionId, question: request.questions[0]?.question ?? '' })
        return { answers: [{ id: request.questions[0]!.id, selected: ['Proceed'] }] }
      },
    })
    const callbackOpened = await client.openSession(otherSessionId)
    expect(callbackOpened.kind, resultSummary(callbackOpened)).toBe('ok')
    assert(callbackOpened.kind === 'ok')
    const callbackSession: NativeSession = callbackOpened.value
    const callbackUnsupported = await callbackSession.readPendingInteractions()
    expect(callbackUnsupported.kind).toBe('unsupported')
    expect(callbackUnsupported.kind === 'unsupported' ? callbackUnsupported.code : '').toBe('NATIVE_INTERACTION_MODE_REQUIRED')
    const callbackAnswer = await callbackSession.answerQuestion(targetRefA, {
      answers: [{ id: 'c1-question', selected: ['Proceed'] }],
    })
    expect(callbackAnswer.kind).toBe('unsupported')
    const otherSettled = await workEvent(host,
      event => event.kind === 'question-settled' && event.sessionId === otherSessionId,
      'callback-mode non-target Host question-settled')
    expect(otherSettled.answers?.[0]?.selected?.[0]).toBe('Proceed')
    expect(callbackAnswers).toEqual([{ sessionId: otherSessionId, question: 'Continue the C1 test?' }])
    await callbackSession.close()
    await client.close()
    client = undefined
    await scene.stopHost(host)
    host = undefined

    // ---- Keyless Approval via live-query answers and settles the Host ----
    host = await scene.startHost({ scenario: 'approval-allow', keylessApproval: true, cancelAgent: true })
    const approvalWorkspace = join(scene.workDir, 'x1l-approval-workspace')
    mkdirSync(approvalWorkspace, { recursive: true, mode: 0o700 })
    const childC = await runNativeChild(scene, host, `
      const { attachNativeClient } = await import(process.env.X1L_NATIVE_ENTRY)
      try {
        const client = await attachNativeClient({
          dshAnchor: process.env.X1L_ANCHOR,
          profile: 'pi-tui',
          expectedScopeId: process.env.X1L_SCOPE,
          expectedInstanceId: process.env.X1L_INSTANCE,
          interactionMode: 'live-query',
        })
        try {
          const workspace = await client.createWorkspace(process.env.X1L_WORKSPACE)
          if (workspace.kind !== 'committed') throw new Error('workspace: ' + workspace.kind)
          const created = await client.createSession({ workspaceId: workspace.value.workspace.workspaceId, agentPreset: 'standard' })
          if (created.kind !== 'committed') throw new Error('create: ' + created.kind)
          const opened = await client.openSession(created.value.sessionId)
          if (opened.kind !== 'ok') throw new Error('open: ' + opened.kind)
          const prompt = await opened.value.prompt({ content: [{ type: 'text', text: 'interaction-keyless-approval' }] })
          if (prompt.kind !== 'accepted') throw new Error('prompt: ' + prompt.kind)
          const snapshot = await opened.value.readPendingInteractions({ waitMs: 120000 })
          if (snapshot.kind !== 'ok') throw new Error('snapshot: ' + snapshot.kind)
          const observed = snapshot.value.interactions.find(item => item.ref.kind === 'approval')
          if (observed === undefined) throw new Error('no approval observed: ' + JSON.stringify(snapshot.value))
          process.send?.({ type: 'observed', value: snapshot.value, ref: observed.ref, toolName: observed.toolName })
          const responded = await opened.value.respondApproval(observed.ref, 'allowed-once')
          if (responded.kind !== 'acknowledged-unconfirmed') throw new Error('respond: ' + JSON.stringify(responded))
          process.send?.({ type: 'responded', result: responded, callId: observed.ref.callId })
          await opened.value.close()
          await client.close()
        } finally {
          await client.close()
        }
      } catch (error) {
        process.send?.({ type: 'error', message: String(error && error.stack || error) })
        process.exitCode = 1
      }
    `, { X1L_WORKSPACE: approvalWorkspace })
    expectChildOk(childC, 'child C')
    const observedC = messageOf(childC, 'observed', 'child C')
    expect(observedC.value.completeness).toBe('observed-only')
    expect(observedC.toolName).toBe('interaction_approval_probe')
    expect(observedC.ref.kind).toBe('approval')
    expect('clientId' in observedC.ref).toBe(false)
    const approvalOutcome = await workEvent(host,
      event => event.kind === 'interaction-approval-outcome' && event.withCallId === false,
      'keyless approval outcome')
    expect(approvalOutcome.outcome).toBe('allowed-once')
    expect(existsSync(join(host.workloadRoot!, 'interaction-approval.marker'))).toBe(true)
    await scene.waitForSessionEvent(String(approvalOutcome.sessionId), 0,
      event => event.type === 'turn/end',
      'keyless approval turn/end')

    // ---- Host cancel revokes a pending live-query observation ----
    const cancelWorkspace = join(scene.workDir, 'x1l-cancel-workspace')
    mkdirSync(cancelWorkspace, { recursive: true, mode: 0o700 })
    const cancelMessages: Record<string, any>[] = []
    let cancelStderr = ''
    const cancelChild = spawn(process.execPath, ['--input-type=module', '--eval', `
      const { attachNativeClient } = await import(process.env.X1L_NATIVE_ENTRY)
      try {
        const client = await attachNativeClient({
          dshAnchor: process.env.X1L_ANCHOR,
          profile: 'pi-tui',
          expectedScopeId: process.env.X1L_SCOPE,
          expectedInstanceId: process.env.X1L_INSTANCE,
          interactionMode: 'live-query',
        })
        try {
          const workspace = await client.createWorkspace(process.env.X1L_WORKSPACE)
          if (workspace.kind !== 'committed') throw new Error('workspace: ' + workspace.kind)
          const created = await client.createSession({ workspaceId: workspace.value.workspace.workspaceId, agentPreset: 'standard' })
          if (created.kind !== 'committed') throw new Error('create: ' + created.kind)
          const opened = await client.openSession(created.value.sessionId)
          if (opened.kind !== 'ok') throw new Error('open: ' + opened.kind)
          const prompt = await opened.value.prompt({ content: [{ type: 'text', text: 'interaction-keyless-approval' }] })
          if (prompt.kind !== 'accepted') throw new Error('prompt: ' + prompt.kind)
          const snapshot = await opened.value.readPendingInteractions({ waitMs: 120000 })
          if (snapshot.kind !== 'ok') throw new Error('snapshot: ' + snapshot.kind)
          const observed = snapshot.value.interactions.find(item => item.ref.kind === 'approval')
          if (observed === undefined) throw new Error('no approval observed: ' + JSON.stringify(snapshot.value))
          process.send?.({ type: 'observed', sessionId: created.value.sessionId, ref: observed.ref })
          const deadline = Date.now() + 120000
          let removed = false
          while (Date.now() < deadline) {
            const after = await opened.value.readPendingInteractions()
            if (after.kind === 'ok' && after.value.interactions.length === 0) { removed = true; break }
            await new Promise(resolve => setTimeout(resolve, 25))
          }
          if (!removed) throw new Error('the cancelled interaction was not removed from the observation set')
          const late = await opened.value.respondApproval(observed.ref, 'rejected')
          if (late.kind !== 'not-observed') throw new Error('late respond after cancel: ' + JSON.stringify(late))
          process.send?.({ type: 'cancelled', removed, late: late.kind })
          await opened.value.close()
          await client.close()
        } finally {
          await client.close()
        }
      } catch (error) {
        process.send?.({ type: 'error', message: String(error && error.stack || error) })
        process.exitCode = 1
      }
    `], {
      env: {
        ...process.env,
        HOME: scene.installation.base.env.HOME,
        DSH_HOME: scene.installation.dshHome,
        SPLIT_PROCESS_DSH_ANCHOR: scene.installation.anchor,
        X1L_NATIVE_ENTRY: pathToFileURL(installedNativeEntry(scene)).href,
        X1L_ANCHOR: scene.installation.anchor,
        X1L_SCOPE: scene.scope.scopeId,
        X1L_INSTANCE: host.ready.localHost.instanceId,
        X1L_WORKSPACE: cancelWorkspace,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    assert(cancelChild.stderr !== null)
    cancelChild.stderr.on('data', chunk => { cancelStderr += String(chunk) })
    cancelChild.on('message', message => { cancelMessages.push(message as Record<string, any>) })
    const cancelOutcome = await waitFor('cancel child observed message', () => cancelMessages,
      messages => messages.some(message => message.type === 'observed' || message.type === 'error'))
    expect(cancelOutcome.find(message => message.type === 'error'), cancelStderr).toBeUndefined()
    const cancelObserved = cancelOutcome.find(message => message.type === 'observed')!
    expect(cancelObserved.ref.kind).toBe('approval')
    expect(host.cancelAgentBarrierPath).toBeTruthy()
    writeFileSync(host.cancelAgentBarrierPath!, 'cancel\n', { mode: 0o600, flag: 'wx' })
    await workEvent(host, event => event.kind === 'agent-cancel-requested', 'Host agent cancel requested')
    const cancelExit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => { cancelChild.kill('SIGKILL'); reject(new Error('cancel child timed out: ' + cancelStderr)) }, 180_000)
      cancelChild.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }) })
      cancelChild.on('error', reject)
    })
    expect(cancelExit, cancelStderr).toEqual({ code: 0, signal: null })
    expect(cancelMessages.find(message => message.type === 'error'), cancelStderr).toBeUndefined()
    expect(cancelMessages.find(message => message.type === 'cancelled')).toMatchObject({ removed: true, late: 'not-observed' })
    await workEvent(host, event => event.kind === 'approval-failed', 'Host approval cancellation failed record')
    const cancelOutcomeEvent = await workEvent(host,
      event => event.kind === 'interaction-approval-outcome' && event.sessionId === String(cancelObserved.sessionId),
      'cancelled approval outcome')
    expect(cancelOutcomeEvent.outcome).not.toBe('allowed-once')
    await scene.stopHost(host)
    host = undefined
  } finally {
    await client?.close()
    if (host !== undefined) await scene.stopHost(host).catch(() => undefined)
    restoreEnv()
    await scene.dispose()
  }
})
