/**
 * FR1 `/model` command Team seam: the ONE gesture admission between the picker
 * and the exact captured Session scope. Proves the command (not the picker)
 * captures the owner, re-verifies it after every await/confirmation delay,
 * routes the write through the SAME `withWriter` Session barrier and derives
 * the OFF-confirmation condition only from the official projection fact.
 *
 * @module @xmoon76/dsh-pi-tui/model-team-command.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { TransitionInProgressError } from '../../src/app/session/operation-barrier.ts'
import { SessionScopeSupersededError } from '../../src/app/session/scope.ts'
import type { ModelPickerRequest, ModelPresentation } from '../../src/app/command/model-presentation.ts'
import type { TeamModeSnapshot, TeamModeWriteOutcome } from '../../src/runtime/team-mode-port.ts'
import type { SectionMutationOutcome } from '../../src/runtime/config-port.ts'
import { createModelCommands, TEAM_DEFAULT_SAVE_FAILED_NOTICE, type ModelCommandDeps } from '../../src/tui/commands/models.ts'
import type { ModelDirectoryDto } from '../../src/runtime/catalog-port.ts'

const DIRECTORY: ModelDirectoryDto = {
  default: { provider: 'p', model: 'm' },
  routableProviders: ['p'],
  groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }],
  failures: [],
}

interface FakeTeam {
  snapshot: TeamModeSnapshot
  outcome: TeamModeWriteOutcome
  readonly setCalls: Array<{ sessionId: string; enabled: boolean }>
}

function makeTeam(snapshot: TeamModeSnapshot, outcome: TeamModeWriteOutcome = { kind: 'committed' }): FakeTeam {
  return { snapshot, outcome, setCalls: [] }
}

interface FakeTeamDefault {
  defaultEnabled: boolean
  revision: number
  generation: object
  readKind: 'ready' | 'unavailable' | 'unreadable'
  outcome?: SectionMutationOutcome | Error
  readonly setCalls: Array<{ enabled: boolean; revision: number; generation: object }>
}

function makeTeamDefault(defaultEnabled: boolean): FakeTeamDefault {
  return { defaultEnabled, revision: 3, generation: {}, readKind: 'ready', setCalls: [] }
}

function openCommand(options: {
  readonly team: FakeTeam
  readonly live?: boolean
  readonly sessionId?: string | undefined
  readonly writerThrows?: unknown
  readonly readAfterRun?: TeamModeSnapshot
  readonly teamDefault?: FakeTeamDefault
  readonly configReadiness?: 'ready' | 'stale' | 'unavailable'
  readonly notifies?: Array<{ text: string; kind?: 'info' | 'error' }>
  readonly diagLines?: string[]
  readonly signal?: AbortSignal
}): Promise<ModelPickerRequest> {
  const signal = options.signal ?? new AbortController().signal
  const sessionId = 'sessionId' in options ? options.sessionId : 's1'
  const scope = { sessionId } as never
  const liveScope = options.live === false ? undefined : ({ sessionId } as never)
  const team = options.team
  let current = true
  let reads = 0
  const teamMode = {
    read: () => {
      reads += 1
      if (options.readAfterRun !== undefined && reads > 1) return options.readAfterRun
      return team.snapshot
    },
    subscribe: () => () => {},
    setEnabled: async (calledSessionId: string, enabled: boolean) => {
      team.setCalls.push({ sessionId: calledSessionId, enabled })
      return team.outcome
    },
  }
  const runner = {
    signal,
    currentSessionId: sessionId as string | undefined,
    diag: createDiag({
      filePath: undefined,
      stderrLevel: 'off',
      ...(options.diagLines === undefined ? {} : { sinks: [{ write: (line: string) => { options.diagLines!.push(line) } }] }),
    }),
    catalog: {
      models: {
        available: () => true,
        loadDirectory: async () => DIRECTORY,
        sessionSelection: () => undefined,
        selectSessionModel: async () => ({ ownership: 'current', outcome: { kind: 'committed', value: { provider: 'p', model: 'm' } } }),
      },
      presets: { available: () => false },
      skills: { available: () => false },
    },
    captureSessionScope: () => scope,
    captureLiveSessionScope: () => liveScope,
    isSessionScopeCurrent: () => current,
    withWriter: async (writerScope: unknown, task: () => unknown) => {
      assert.equal(writerScope, liveScope, 'write uses the captured live scope')
      if (options.writerThrows !== undefined) throw options.writerThrows
      return await task()
    },
    teamMode,
    refreshStatus: () => {},
    updateWelcomeCard: () => {},
    setModelSelectionPending: () => {},
    sessionTransitionPending: () => false,
    backendKind: 'direct' as const,
    config: options.teamDefault === undefined ? {} : {
      configReadiness: () => options.configReadiness ?? 'ready',
      teamDefault: {
        read: () => options.teamDefault!.readKind === 'ready'
          ? {
              kind: 'ready' as const,
              generation: options.teamDefault!.generation,
              revision: options.teamDefault!.revision,
              effective: { defaultEnabled: options.teamDefault!.defaultEnabled },
              inherited: { defaultEnabled: false },
              overridden: { defaultEnabled: options.teamDefault!.defaultEnabled },
            }
          : { kind: options.teamDefault!.readKind, reason: 'not current' },
        setDefaultEnabled: async (enabled: boolean, revision: number, generation: object) => {
          options.teamDefault!.setCalls.push({ enabled, revision, generation })
          const outcome = options.teamDefault!.outcome
          if (outcome instanceof Error) throw outcome
          if (outcome !== undefined) return outcome
          options.teamDefault!.defaultEnabled = enabled
          options.teamDefault!.revision += 1
          return { kind: 'accepted' as const }
        },
      },
    },
  }
  let captured: ModelPickerRequest | undefined
  const presentation: ModelPresentation = {
    notify: (text: string, kind?: 'info' | 'error') => { options.notifies?.push({ text, kind }) },
    open: (request) => {
      captured = request
      return {
        setLoading: () => {},
        setDirectory: () => {},
        setLoadError: () => {},
        isDisposed: () => false,
        close: () => {},
      }
    },
  }
  const deps = {
    runner,
    app: {} as never,
    modelPresentation: presentation,
    registerOne: () => {},
    recordCommandDraftDisposition: () => {},
    notifyOutcome: () => {},
  } as unknown as ModelCommandDeps
  const commands = createModelCommands(deps)
  // A "stale scope after admission" test flips `current` once begin() admitted.
  return commands.openModel('models').then(() => {
    assert.ok(captured !== undefined, 'the command opened the presentation')
    // Make a second call to `isSessionScopeCurrent` false after the first
    // admission when requested (the closure test needs this).
    const returned = captured!
    Object.defineProperty(returned, '__setStale', { value: () => { current = false }, enumerable: false })
    return returned
  })
}

test('the command admits a Team gesture against the exact captured scope', async () => {
  const team = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const request = await openCommand({ team })
  assert.ok(request.team !== undefined, 'the PiTui request carries the Team seam')
  const admission = request.team!.begin()
  assert.equal(admission.kind, 'admitted')
  if (admission.kind !== 'admitted') return
  assert.equal(admission.attempt.enabled, true, 'OFF → On')
  assert.equal(admission.attempt.confirmRequired, false, 'no recorded request needs no confirmation')
  assert.deepEqual(await admission.attempt.run(), { kind: 'committed' })
  assert.deepEqual(team.setCalls, [{ sessionId: 's1', enabled: true }], 'one Host write through the writer barrier')
})

test('a recorded model request makes the OFF gesture require the confirmation seat', async () => {
  const team = makeTeam({ kind: 'ready', enabled: true, modelRequestHistory: 'recorded' })
  const request = await openCommand({ team })
  const admission = request.team!.begin()
  assert.equal(admission.kind, 'admitted')
  if (admission.kind !== 'admitted') return
  assert.equal(admission.attempt.enabled, false, 'On → OFF')
  assert.equal(admission.attempt.confirmRequired, true)
  // The seat's run still writes once (the seat owns the user's Confirm).
  assert.deepEqual(await admission.attempt.run(), { kind: 'committed' })
  assert.deepEqual(team.setCalls, [{ sessionId: 's1', enabled: false }])
})

test('the write re-verifies the captured scope after the confirmation delay', async () => {
  const team = makeTeam({ kind: 'ready', enabled: true, modelRequestHistory: 'recorded' })
  const request = await openCommand({ team })
  const admission = request.team!.begin()
  assert.equal(admission.kind, 'admitted')
  if (admission.kind !== 'admitted') return
  // The scope moved while the confirmation seat was open.
  ;(request as unknown as { __setStale(): void }).__setStale()
  const outcome = await admission.attempt.run()
  assert.equal(outcome.kind, 'cancelled')
  assert.match(outcome.kind === 'cancelled' ? outcome.reason : '', /Session changed/u)
  assert.equal(team.setCalls.length, 0, 'a stale confirmation never dispatches')
})

test('writer refusals are cancellations and an already-saved fresh read is not written again', async () => {
  const transitioning = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const first = await openCommand({ team: transitioning, writerThrows: new TransitionInProgressError() })
  const refused = first.team!.begin()
  assert.equal(refused.kind, 'admitted')
  if (refused.kind === 'admitted') {
    const outcome = await refused.attempt.run()
    assert.equal(outcome.kind, 'cancelled')
  }

  const superseded = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const second = await openCommand({ team: superseded, writerThrows: new SessionScopeSupersededError() })
  const lost = second.team!.begin()
  assert.equal(lost.kind, 'admitted')
  if (lost.kind === 'admitted') {
    const outcome = await lost.attempt.run()
    assert.equal(outcome.kind, 'cancelled')
    assert.match(outcome.kind === 'cancelled' ? outcome.reason : '', /Session changed/u)
  }

  // The first read reports OFF; the fresh read before the write proves the
  // Host already carries the target, so no duplicate team/mode is appended.
  const already = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const third = await openCommand({
    team: already,
    readAfterRun: { kind: 'ready', enabled: true, modelRequestHistory: 'none' },
  })
  const done = third.team!.begin()
  assert.equal(done.kind, 'admitted')
  if (done.kind === 'admitted') assert.deepEqual(await done.attempt.run(), { kind: 'committed' })
  assert.equal(already.setCalls.length, 0)
})

test('a second Team gesture is refused for the WHOLE admitted lifetime, including a Retry', async () => {
  const team = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' }, { kind: 'rejected', reason: 'refused before dispatch' })
  const request = await openCommand({ team })
  const first = request.team!.begin()
  assert.equal(first.kind, 'admitted')
  assert.equal(request.team!.begin().kind, 'refused', 'a second gesture is refused while admitted')
  if (first.kind !== 'admitted') return
  // The attempt is held for its LIFETIME: the first settlement does NOT release
  // the latch (a confirmation Retry reuses the same attempt).
  assert.deepEqual(await first.attempt.run(), { kind: 'rejected', reason: 'refused before dispatch' })
  assert.deepEqual(team.setCalls, [{ sessionId: 's1', enabled: true }])
  const afterSettle = request.team!.begin()
  assert.equal(afterSettle.kind, 'refused', 'settlement alone keeps the admission')
  // Retry re-runs the SAME attempt while the latch is still held.
  team.outcome = { kind: 'committed' }
  assert.deepEqual(await first.attempt.run(), { kind: 'committed' })
  assert.deepEqual(team.setCalls, [{ sessionId: 's1', enabled: true }, { sessionId: 's1', enabled: true }])
  // Only an explicit abandon (seat closed / gesture released) frees it.
  first.attempt.abandon?.()
  const freed = request.team!.begin()
  assert.equal(freed.kind, 'admitted')
  if (freed.kind === 'admitted') freed.attempt.abandon?.()
})

test('abandon during an in-flight run defers the release until it settles', async () => {
  const team = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const request = await openCommand({ team })
  const admitted = request.team!.begin()
  assert.equal(admitted.kind, 'admitted')
  if (admitted.kind !== 'admitted') return
  // run() executes synchronously up to its writer await, so it is `running`
  // when abandon() is called; the release must be deferred.
  const running = admitted.attempt.run()
  admitted.attempt.abandon?.() // must NOT release while running
  assert.equal(request.team!.begin().kind, 'refused', 'abandon during a run must not release the latch')
  await running
  // The deferred abandon releases only when the run settles.
  assert.equal(request.team!.begin().kind, 'admitted')
})

test('a committed Team mode change syncs agent-team.defaultEnabled through the captured revision and generation', async () => {
  const team = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const teamDefault = makeTeamDefault(false)
  const notifies: Array<{ text: string; kind?: 'info' | 'error' }> = []
  const request = await openCommand({ team, teamDefault, notifies })
  const admission = request.team!.begin()
  assert.equal(admission.kind, 'admitted')
  if (admission.kind !== 'admitted') return
  assert.deepEqual(await admission.attempt.run(), { kind: 'committed' })
  assert.deepEqual(team.setCalls, [{ sessionId: 's1', enabled: true }])
  assert.deepEqual(teamDefault.setCalls, [{ enabled: true, revision: 3, generation: teamDefault.generation }])
  assert.equal(teamDefault.defaultEnabled, true)
  assert.equal(notifies.length, 0)
})

test('the confirmed OFF path also syncs agent-team.defaultEnabled after the committed write', async () => {
  const team = makeTeam({ kind: 'ready', enabled: true, modelRequestHistory: 'recorded' })
  const teamDefault = makeTeamDefault(true)
  const request = await openCommand({ team, teamDefault })
  const admission = request.team!.begin()
  assert.equal(admission.kind, 'admitted')
  if (admission.kind !== 'admitted') return
  assert.equal(admission.attempt.confirmRequired, true)
  assert.deepEqual(await admission.attempt.run(), { kind: 'committed' })
  assert.deepEqual(teamDefault.setCalls, [{ enabled: false, revision: 3, generation: teamDefault.generation }])
  assert.equal(teamDefault.defaultEnabled, false)
})

test('an already-equal agent-team default is not written again and no notice is sent', async () => {
  const team = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const teamDefault = makeTeamDefault(true)
  const notifies: Array<{ text: string; kind?: 'info' | 'error' }> = []
  const request = await openCommand({ team, teamDefault, notifies })
  const admission = request.team!.begin()
  assert.equal(admission.kind, 'admitted')
  if (admission.kind !== 'admitted') return
  assert.deepEqual(await admission.attempt.run(), { kind: 'committed' })
  assert.equal(teamDefault.setCalls.length, 0)
  assert.equal(notifies.length, 0)
})

test('a rejected Team write and an already-saved fresh read never touch the agent-team default', async () => {
  const rejected = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' }, { kind: 'rejected', reason: 'refused before dispatch' })
  const rejectedDefault = makeTeamDefault(false)
  const first = await openCommand({ team: rejected, teamDefault: rejectedDefault })
  const refused = first.team!.begin()
  assert.equal(refused.kind, 'admitted')
  if (refused.kind === 'admitted') assert.equal((await refused.attempt.run()).kind, 'rejected')
  assert.equal(rejectedDefault.setCalls.length, 0)

  const already = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const alreadyDefault = makeTeamDefault(false)
  const second = await openCommand({
    team: already,
    teamDefault: alreadyDefault,
    readAfterRun: { kind: 'ready', enabled: true, modelRequestHistory: 'none' },
  })
  const done = second.team!.begin()
  assert.equal(done.kind, 'admitted')
  if (done.kind === 'admitted') assert.deepEqual(await done.attempt.run(), { kind: 'committed' })
  assert.equal(already.setCalls.length, 0)
  assert.equal(alreadyDefault.setCalls.length, 0)
})

test('a non-current or unreadable agent-team default is skipped, keeps the committed change and notifies once', async () => {
  for (const setup of [
    { label: 'stale readiness', readiness: 'stale' as const, readKind: 'ready' as const, message: 'team default save skipped' },
    { label: 'unavailable read', readiness: 'ready' as const, readKind: 'unavailable' as const, message: 'team default save skipped' },
    { label: 'unreadable read', readiness: 'ready' as const, readKind: 'unreadable' as const, message: 'team default save skipped' },
  ]) {
    const team = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
    const teamDefault = makeTeamDefault(false)
    teamDefault.readKind = setup.readKind
    const notifies: Array<{ text: string; kind?: 'info' | 'error' }> = []
    const diagLines: string[] = []
    const request = await openCommand({
      team,
      teamDefault,
      configReadiness: setup.readiness,
      notifies,
      diagLines,
    })
    const admission = request.team!.begin()
    assert.equal(admission.kind, 'admitted')
    if (admission.kind !== 'admitted') continue
    assert.deepEqual(await admission.attempt.run(), { kind: 'committed' }, setup.label)
    assert.equal(teamDefault.setCalls.length, 0, setup.label)
    assert.equal(notifies.length, 1, setup.label)
    assert.deepEqual(notifies[0], { text: TEAM_DEFAULT_SAVE_FAILED_NOTICE, kind: 'info' }, setup.label)
    assert.ok(diagLines.some(line => line.includes(setup.message)), setup.label)
  }
})

test('a refused or unconfirmed or throwing agent-team default write keeps the committed change and notifies once', async () => {
  for (const outcome of [
    { kind: 'conflict' as const, reason: 'the agent-team section changed' },
    { kind: 'rejected' as const, reason: 'Host refused the write' },
    { kind: 'outcome-unconfirmed' as const, reason: 'reply lost' },
    new Error('transport died'),
  ]) {
    const team = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
    const teamDefault = makeTeamDefault(false)
    teamDefault.outcome = outcome
    const notifies: Array<{ text: string; kind?: 'info' | 'error' }> = []
    const diagLines: string[] = []
    const request = await openCommand({ team, teamDefault, notifies, diagLines })
    const admission = request.team!.begin()
    assert.equal(admission.kind, 'admitted')
    if (admission.kind !== 'admitted') continue
    assert.deepEqual(await admission.attempt.run(), { kind: 'committed' })
    assert.equal(teamDefault.setCalls.length, 1)
    assert.equal(notifies.length, 1)
    assert.deepEqual(notifies[0], { text: TEAM_DEFAULT_SAVE_FAILED_NOTICE, kind: 'info' })
    assert.ok(diagLines.some(line => line.includes('team default save failed')))
  }
})

test('an aborted runner keeps the committed change without notifying the exiting surface', async () => {
  const team = makeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const teamDefault = makeTeamDefault(false)
  teamDefault.outcome = { kind: 'rejected', reason: 'Host refused the write' }
  const notifies: Array<{ text: string; kind?: 'info' | 'error' }> = []
  const diagLines: string[] = []
  const controller = new AbortController()
  controller.abort()
  const request = await openCommand({ team, teamDefault, notifies, diagLines, signal: controller.signal })
  const admission = request.team!.begin()
  assert.equal(admission.kind, 'admitted')
  if (admission.kind !== 'admitted') return
  assert.deepEqual(await admission.attempt.run(), { kind: 'committed' })
  assert.equal(teamDefault.setCalls.length, 1)
  assert.equal(notifies.length, 0)
  assert.ok(diagLines.some(line => line.includes('team default save failed')))
})
