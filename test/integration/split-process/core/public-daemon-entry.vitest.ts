/**
 * Split-process public-entry business anchor.
 *
 * The ONLY evidence here is the REAL installed `dsh --profile …` CLI under a
 * native PTY, the product's own foreground Client, the detached public Host it
 * authenticates, the durable Session records and the public daemon management
 * commands. Nothing pre-starts a Host, injects an internal Client role or
 * reaches a private record sink: a public Client legitimately has none.
 */

import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { createSplitProcessScene, type PublicDaemonLaunch } from '../../../support/split-process-fixture.ts'

async function frameText(launch: PublicDaemonLaunch): Promise<string> {
  return await launch.text()
}

async function waitForFrame(
  launch: PublicDaemonLaunch,
  text: string,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await frameText(launch).catch(() => '')
    if (frame.includes(text)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the current frame never showed ${JSON.stringify(text)}; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function waitForFrameMatch(
  launch: PublicDaemonLaunch,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await frameText(launch).catch(() => '')
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the current frame never matched; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

async function exitPublicLaunch(
  launch: PublicDaemonLaunch,
  label: string,
): Promise<{ code: number | null; signal: string | null; text: string }> {
  await launch.submit('/exit')
  const started = Date.now()
  let exit: { code: number | null; signal: string | null; text: string }
  for (;;) {
    const state = await launch.state()
    if (state.exited) {
      exit = await launch.waitForExit(5_000)
      break
    }
    const frame = await launch.text()
    if (frame.includes('Keep working and disconnect')) {
      await launch.press('Enter')
    }
    if (Date.now() - started >= 120_000) {
      throw new Error(`${label}: /exit did not reach a terminal fact; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(100)
  }
  expect(exit.code, `${label}: the public CLI exit code`).toBe(0)
  expect(exit.signal, `${label}: the public CLI exit signal`).toBe(null)
  if (launch.client !== null) {
    expect(exit.text, `${label}: the daemon detach line`).toContain('Disconnected from dsh-pi-tui (daemon client).')
  }
  await launch.close()
  return exit
}

test('starts one real public daemon Client and Host from the installed CLI', async () => {
  const scene = await createSplitProcessScene()
  let launch: PublicDaemonLaunch | undefined
  let testError: unknown
  try {
    const before = new Set(await scene.sessionIds())
    launch = await scene.startPublicDaemon({
      label: 'cold',
      backend: 'daemon',
      cols: 140,
      rows: 40,
      loaderDump: true,
    })
    expect(launch.ready, 'the public daemon launch reached a usable surface').toBe(true)
    expect(launch.refused).toBe(false)
    expect(launch.cli, 'the real public CLI identity').not.toBeNull()
    expect(launch.client, 'the real foreground Client identity').not.toBeNull()
    expect(launch.host, 'the detached public Host identity').not.toBeNull()
    await waitForFrame(launch, '❯', 'public daemon composer')

    const rows = launch.loaderRows
    expect(rows, 'the parent daemon Loader dump').not.toBeNull()
    const byId = new Map((rows ?? []).map(row => [row.id, row]))
    const rowOf = (id: string) => byId.get(`include:${id}`) ?? byId.get(id)
    for (const id of [
      'session', 'session-persistence-jsonl', 'storage-json', 'jobs', 'typert-gateway',
      'remote-access', 'deepseek-account', 'authorization', 'credentials', 'workspace',
      'job-controller', 'webserver',
      'pi-tui-performance-host', 'workspace-files', 'workspace-controller',
      'directory-picker', 'pi-tui-schedule',
    ]) {
      const row = rowOf(id)
      expect(row, `the real parent Loader row ${id} (actual ids: ${[...byId.keys()].join(',')})`).toBeDefined()
      expect(row?.disabled, `the second Host authority row ${id} is disabled`).toBe(true)
    }
    for (const id of ['timer', 'llm', 'tools']) {
      const row = rowOf(id)
      if (row !== undefined) expect(row.disabled, `the stateless Loader row ${id} is not disabled`).not.toBe(true)
    }
    expect(new Set(rows?.map(row => row.id)).size, 'the Loader dump has unique row ids').toBe(rows?.length)

    const status = await launch.daemonStatus()
    expect(status.exit.code, 'public daemon status exit code').toBe(0)
    expect(status.exit.signal).toBe(null)
    expect(status.fields.host, `public daemon status host (${JSON.stringify(status.fields)})`).toBe('ready')
    expect(status.fields.manager).toBe('process')
    expect(status.fields.unit).toBe('none')
    expect(status.fields['unit-state']).toBe('not-found')
    expect(status.fields.compatibility).toBe('compatible')
    expect(status.fields['user-manager'], `public daemon user-manager (${JSON.stringify(status.fields)})`).toBe('not-checked')
    expect(launch.host?.schema, 'the real published Host identity schema').toBe(process.platform === 'darwin' ? 2 : 1)
    expect(launch.hostAttempt, 'the launch projected its real Host attempt').not.toBeNull()
    expect(launch.hostAttempt?.winner).toBe(true)
    expect(launch.hostAttempt?.published).toBe(true)

    if (process.platform === 'linux') {
      const host = launch.host!
      const client = launch.client!
      const beforeNames = await launch.kernelState()
      expect(beforeNames.hostState).toBe('alive')
      expect(beforeNames.clientState).toBe('alive')
      expect(beforeNames.hostPid).toBe(host.pid)
      expect(beforeNames.hostBirth).toBe(host.birth)
      expect(beforeNames.clientPid).toBe(client.pid)
      expect(readFileSync(`/proc/${host.pid}/task/${host.pid}/comm`, 'utf8').trimEnd()).toBe('xmdsh-host')
      expect(readFileSync(`/proc/${client.pid}/task/${client.pid}/comm`, 'utf8').trimEnd()).toBe('xmdsh-client')
      const afterNames = await launch.kernelState()
      expect(afterNames.hostState).toBe('alive')
      expect(afterNames.clientState).toBe('alive')
      expect(afterNames.hostPid).toBe(host.pid)
      expect(afterNames.hostBirth).toBe(host.birth)
      expect(afterNames.clientPid).toBe(client.pid)
    }

    const sessionId = await scene.waitForNewSessionId(before, 'public cold activated Session')
    const header = await scene.waitForHostSessionHeader(sessionId, 'public cold Session header')
    expect(header.type, 'the durable Session header').toBe('session')
    await waitForFrameMatch(launch, frame => frame.split('\n').filter(line => line.trim() !== '').slice(-3).join('\n').includes('stub/stub'),
      'public cold Footer shows the real Host model before the first prompt')
    // Sample durable events only after the Footer observation: an earlier empty
    // snapshot says nothing about writes caused while the frame was settling.
    const preSubmitEvents = scene.sessionEvents(sessionId) ?? []
    expect(preSubmitEvents.some(event => event.type === 'user/message' || event.type === 'turn/start'),
      'normal cold launch activates one Session with zero user/message or turn/start before input').toBe(false)
    expect(preSubmitEvents.some(event => event.type === 'model/selection' || event.type === 'request/header'),
      'configuration observation must not write a model selection or request before input').toBe(false)

    await launch.submit('public cold start')
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes('public cold start'),
      'public cold user prompt')
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'assistant/message' && JSON.stringify(event.data ?? {}).includes('stub answer'),
      'public cold assistant answer')
    expect([...(await scene.sessionIds())].sort(), 'first prompt writes to the activated Session without creating a second one')
      .toEqual([...before, sessionId].sort())
    await waitForFrame(launch, 'stub answer', 'public cold painted answer')

    const beforeExitHost = await launch.kernelState()
    await exitPublicLaunch(launch, 'public cold launch')
    const afterExitHost = await launch.kernelState()
    expect(afterExitHost.hostPid, 'the same Host PID survives the Client /exit').toBe(beforeExitHost.hostPid)
    expect(afterExitHost.hostState, 'the captured Host kernel identity survives the Client /exit').toBe('alive')
    const stillRunning = await launch.daemonStatus()
    expect(stillRunning.fields.host, 'the Host survives the Client /exit').toBe('ready')

    await launch.stopHost()
    const stopped = await launch.daemonStatus()
    expect(stopped.fields.host, `public daemon host after stop (${JSON.stringify(stopped.fields)})`).toBe('stopped')
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardown: Error[] = []
    if (launch !== undefined) {
      try {
        if (!launch.closed) await launch.reclaim()
      } catch (error) {
        teardown.push(asError(error))
      }
    }
    try {
      await scene.dispose()
    } catch (error) {
      teardown.push(asError(error))
    }
    if (teardown.length > 0) {
      if (testError !== undefined) {
        throw new AggregateError([testError, ...teardown],
          'the public daemon business test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardown, 'the public daemon business test cleanup failed')
    }
  }
})

test('two cold public daemon launches converge on one authenticated Host', async () => {
  const scene = await createSplitProcessScene()
  const launches: PublicDaemonLaunch[] = []
  let testError: unknown
  try {
    const pair = await scene.startPublicDaemonColdPair({
      launches: [{ label: 'cold-pair-a', backend: 'daemon', cols: 140, rows: 40 }, { label: 'cold-pair-b', backend: 'daemon', cols: 120, rows: 36 }],
    })
    launches.push(...pair.launches)
    expect(pair.winner.published, 'the resolved winner is published').toBe(true)
    expect(pair.winner.winner, 'the resolved Host is the unique winner').toBe(true)
    expect(pair.winner.instanceId, 'the winner is authenticated with an instance').toBeTruthy()
    for (const launch of pair.launches) {
      expect(launch.ready, `${launch.label}: reached a real usable surface`).toBe(true)
      expect(launch.refused).toBe(false)
      expect(launch.host?.pid, `${launch.label}: shares the published winner`).toBe(pair.winner.pid)
      expect(launch.host?.birth).toBe(pair.winner.birth)
      expect(launch.host?.instanceId).toBe(pair.winner.instanceId)
      expect(launch.hostAttempt, `${launch.label}: captured a real Host attempt`).not.toBeNull()
      expect(launch.hostAttempt?.attemptByLaunchId).toBe(launch.launchId)
      expect(launch.registryAbsentBefore, `${launch.label}: strict registry ENOENT before its live attempt capture`).toBe(true)
      expect(launch.registryAbsentAfter, `${launch.label}: strict registry ENOENT after its live attempt capture`).toBe(true)
      await waitForFrame(launch, '❯', `${launch.label} composer`)
    }
    const attempts = pair.launches.map(launch => launch.hostAttempt)
    const attemptKeys = attempts.map(attempt => `${String(attempt?.pid)}:${String(attempt?.birth)}`)
    expect(new Set(attemptKeys).size, `two distinct real Host attempts (${JSON.stringify(attemptKeys)})`).toBe(2)
    const cttyDevices = pair.launches.map(launch => launch.shellTty?.platform === 'darwin'
      ? launch.shellTty.eTdev
      : launch.shellTty?.ttyNr)
    expect(new Set(cttyDevices).size, `two distinct controlling-terminal devices (${JSON.stringify(cttyDevices)})`).toBe(2)
    expect(cttyDevices.every(device => typeof device === 'number' && device > 0 && device !== 0xffffffff)).toBe(true)
    expect(attempts.filter(attempt => attempt?.winner === true)).toHaveLength(1)
    const contender = attempts.find(attempt => attempt?.winner !== true)
    expect(contender, 'one real contender attempt').toBeDefined()
    expect(contender?.published).toBe(false)
    expect(contender?.settled, 'the unpublished contender settled naturally').toBe(true)
    expect(contender?.terminalOutcome).toBe('candidate-exited')

    await pair.launches[0].type('pair-a')
    await waitForFrame(pair.launches[0], 'pair-a', 'pair A input')
    await pair.launches[0].press('Ctrl+U')
    await pair.launches[1].type('pair-b')
    await waitForFrame(pair.launches[1], 'pair-b', 'pair B input')
    await pair.launches[1].press('Ctrl+U')

    const hostPid = pair.winner.pid
    const hostBirth = pair.winner.birth
    await exitPublicLaunch(pair.launches[0], 'cold pair launch A')
    const survivor = await pair.launches[1].kernelState()
    expect(survivor.hostPid, 'the surviving Client keeps the same Host').toBe(hostPid)
    expect(survivor.hostState, 'the Host survives the first Client exit').toBe('alive')
    expect(survivor.clientState, 'the second Client stays live').toBe('alive')
    await pair.launches[1].type('pair-b-after-a')
    await waitForFrame(pair.launches[1], 'pair-b-after-a', 'pair B remains usable after A exits')
    await pair.launches[1].press('Ctrl+U')

    const sessionsBeforeSubmit = [...(await scene.sessionIds())].sort()
    expect(sessionsBeforeSubmit.length, 'cold pair launches activated at least one blank Session on the converged Host').toBeGreaterThanOrEqual(1)
    await pair.launches[1].submit('cold pair convergence')
    const waitStarted = Date.now()
    let sessionId: string | undefined
    while (sessionId === undefined && Date.now() - waitStarted < 30_000) {
      const ids = await scene.sessionIds()
      sessionId = ids.find(id =>
        (scene.sessionEvents(id) ?? []).some(event =>
          event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes('cold pair convergence')))
      if (sessionId === undefined) await sleep(100)
    }
    expect(sessionId, 'cold pair convergence prompt landed on an activated Session').toBeDefined()
    await scene.waitForSessionEvent(sessionId!, 0,
      event => event.type === 'assistant/message' && JSON.stringify(event.data ?? {}).includes('stub answer'),
      'cold pair answer')
    expect([...(await scene.sessionIds())].sort(), 'submitting on the activated pair created no additional Session')
      .toEqual(sessionsBeforeSubmit)
    await exitPublicLaunch(pair.launches[1], 'cold pair launch B')
    const after = await pair.launches[1].kernelState()
    expect(after.hostPid).toBe(hostPid)
    expect(after.hostState, 'the Host survives the last Client exit').toBe('alive')
    expect(after.hostInstanceId).toBe(pair.winner.instanceId)
    const status = await pair.launches[1].daemonStatus()
    expect(status.fields.host, `the Host stays ready before the one stop (${JSON.stringify(status.fields)})`).toBe('ready')
    const stopped = await pair.launches[1].stopHost()
    expect(stopped.reclaimed).toBe(true)
    expect(stopped.normalStop).toBe(true)
    expect(stopped.birth).toBe(hostBirth)
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardown: Error[] = []
    for (const launch of [...launches].reverse()) {
      if (launch.closed) continue
      try {
        await launch.reclaim()
      } catch (error) {
        teardown.push(asError(error))
      }
    }
    try {
      await scene.dispose()
    } catch (error) {
      teardown.push(asError(error))
    }
    if (teardown.length > 0) {
      if (testError !== undefined) {
        throw new AggregateError([testError, ...teardown],
          'the cold-pair test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardown, 'the cold-pair test cleanup failed')
    }
  }
})
