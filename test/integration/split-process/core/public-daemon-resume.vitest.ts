/**
 * Split-process public-entry business anchor: refusal boundaries and durable
 * Session resume/browser/peer survival.
 *
 * Companion to `public-daemon-entry.vitest.ts` (cold launch and convergence).
 * The ONLY evidence here is the REAL installed `dsh --profile …` CLI under a
 * native PTY, the product's own foreground Client, the detached public Host it
 * authenticates and the durable Session records.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { createSplitProcessScene, type PublicDaemonLaunch } from '../../../support/split-process-fixture.ts'

async function frameText(launch: PublicDaemonLaunch): Promise<string> {
  return await launch.text()
}

function fileDigest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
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

test('refuses illegal public backend inputs before creating a split Host', async () => {
  const scene = await createSplitProcessScene()
  const launches: PublicDaemonLaunch[] = []
  let launch: PublicDaemonLaunch | undefined
  let testError: unknown
  try {
    for (const [label, backend] of [['refuse-direct', 'direct'], ['refuse-wire-local', 'wire-local'], ['refuse-empty-env', '']] as const) {
      const before = await scene.sessionIds()
      launch = await scene.startPublicDaemon({ label, backend })
      launches.push(launch)
      expect(launch.refused, `${label}: the invalid backend was accepted`).toBe(true)
      expect(launch.exit, `${label}: the invalid backend produced a real exit`).not.toBeNull()
      expect(launch.exit?.signal, `${label}: the invalid backend must exit normally`).toBeNull()
      expect(typeof launch.exit?.code, `${label}: the invalid backend exit code type`).toBe('number')
      expect(launch.exit?.code, `${label}: the invalid backend exit code`).toBeGreaterThan(0)
      const refusalText = await launch.text({ full: true })
      expect(refusalText, `${label}: the actual backend diagnostic (${refusalText})`).toMatch(
        backend === 'direct' ? /Direct backend has been retired/iu : backend === 'wire-local' ? /wire-local|invalid.*backend|backend.*invalid/iu : /DSH_PI_TUI_BACKEND|invalid|empty/iu,
      )
      expect(launch.host, `${label}: the invalid backend started a Host`).toBeNull()
      expect(launch.client, `${label}: the invalid backend started a Client`).toBeNull()
      expect(existsSync(join(scene.scopeDir, 'instance.json')),
        `${label}: the invalid backend published a Host registry`).toBe(false)
      expect(await scene.publicScopeState()).toMatchObject({ registry: 'absent', launch: 'absent', hosts: [] })
      expect(await scene.sessionIds(), `${label}: the invalid backend created a Session`).toEqual(before)
      await launch.close()
    }

    const sessionsBeforeHeadless = [...await scene.sessionIds()].sort()
    const headless = await scene.runPublicDaemonHeadless({ label: 'refuse-headless', backend: 'daemon' })
    expect(headless.exit.signal, 'the non-TTY daemon launch must exit normally').toBeNull()
    expect(typeof headless.exit.code, 'the non-TTY daemon launch exit code type').toBe('number')
    expect(headless.exit.code, 'the non-TTY daemon launch exit code').toBeGreaterThan(0)
    expect(headless.text, `the non-TTY daemon refusal text (${headless.text})`).toMatch(
      /not a (?:TTY|terminal)|non-interactive|requires (?:an? )?(?:TTY|terminal)|interactive terminal/iu,
    )
    const headlessScope = await scene.publicScopeState()
    expect(headlessScope.registry, 'the non-TTY daemon launch published no Host registry').toBe('absent')
    expect(headlessScope.launch, 'the non-TTY daemon launch published no launch material').toBe('absent')
    expect(headlessScope.hosts, 'the non-TTY daemon launch owned no Host').toEqual([])
    expect([...(await scene.sessionIds())].sort(), 'the non-TTY daemon launch created no Session').toEqual(sessionsBeforeHeadless)

    const beforeMutual = await scene.sessionIds()
    launch = await scene.startPublicDaemon({
      label: 'refuse-session-and-continue',
      backend: 'daemon',
      args: {
        session: 'session-00000000-0000-0000-0000-000000000000',
        continue: true,
      },
    })
    launches.push(launch)
    expect(launch.refused, '--session and -c together must be refused by the product').toBe(true)
    expect(launch.exit?.signal, 'the mutually exclusive launch must exit normally').toBeNull()
    expect(typeof launch.exit?.code, 'the mutually exclusive launch exit code type').toBe('number')
    expect(launch.exit?.code, 'the mutually exclusive launch exit code').toBeGreaterThan(0)
    const mutualText = await launch.text({ full: true })
    expect(mutualText, `the actual mutual-exclusion diagnostic (${mutualText})`).toMatch(
      /--session.*(?:-c|--continue)|(?:-c|--continue).*--session|mutually exclusive/iu,
    )
    expect(launch.host, 'the mutually exclusive launch started a Host').toBeNull()
    expect(existsSync(join(scene.scopeDir, 'instance.json')),
      'the mutually exclusive launch published a Host registry').toBe(false)
    expect(await scene.sessionIds(), 'the mutually exclusive launch created a Session').toEqual(beforeMutual)
    await launch.close()

    // Warm control: a real authenticated Host/Client is already live, so the
    // same true non-TTY daemon command must refuse without changing it.
    const peer = await scene.startPublicDaemon({ label: 'refuse-warm-host', backend: 'daemon' })
    launches.push(peer)
    await waitForFrame(peer, '❯', 'the warm refusal peer composer')
    const warmSession = await scene.waitForNewSessionId(new Set(beforeMutual), 'the warm peer Session')
    await scene.waitForHostSessionHeader(warmSession, 'the warm peer Session header')
    const warmBefore = await peer.kernelState()
    expect(warmBefore.hostState).toBe('alive')
    expect(warmBefore.clientState).toBe('alive')
    const warmRegistry = fileDigest(join(scene.scopeDir, 'instance.json'))
    const warmLaunch = fileDigest(join(scene.scopeDir, 'launch.json'))
    const warmSessions = [...await scene.sessionIds()].sort()
    const retired = await scene.startPublicDaemon({ label: 'refuse-direct-warm', backend: 'direct' })
    launches.push(retired)
    expect(retired.refused).toBe(true)
    expect(retired.exit?.signal).toBeNull()
    expect(retired.exit?.code).toBeGreaterThan(0)
    expect(await retired.text({ full: true })).toMatch(/Direct backend has been retired/iu)
    expect(retired.client).toBeNull()
    expect(retired.host).toBeNull()
    expect(retired.hostAttempt).toBeNull()
    await retired.close()
    const warmHeadless = await scene.runPublicDaemonHeadless({ label: 'refuse-headless-warm', backend: 'daemon' })
    expect(warmHeadless.exit.signal, 'the warm non-TTY daemon launch must exit normally').toBeNull()
    expect(warmHeadless.exit.code, 'the warm non-TTY daemon launch exit code').toBeGreaterThan(0)
    expect(warmHeadless.text, `the warm non-TTY refusal text (${warmHeadless.text})`).toMatch(
      /not a (?:TTY|terminal)|non-interactive|requires (?:an? )?(?:TTY|terminal)|interactive terminal/iu,
    )
    const warmAfter = await peer.kernelState()
    expect(warmAfter.hostPid, 'the warm non-TTY refusal did not replace the Host').toBe(warmBefore.hostPid)
    expect(warmAfter.hostBirth, 'the warm non-TTY refusal did not replace the Host birth').toBe(warmBefore.hostBirth)
    const warmRefusalScope = await scene.publicScopeState()
    expect(warmRefusalScope.registry).toBe('present')
    expect(warmRefusalScope.launch).toBe('present')
    expect(warmRefusalScope.hosts, 'the warm non-TTY refusal left exactly the established peer Host').toEqual([
      { pid: warmBefore.hostPid, birth: warmBefore.hostBirth },
    ])
    expect(warmAfter.hostInstanceId).toBe(warmBefore.hostInstanceId)
    expect(warmAfter.clientPid, 'the warm non-TTY refusal did not replace the Client').toBe(warmBefore.clientPid)
    expect(warmAfter.hostState).toBe('alive')
    expect(warmAfter.clientState).toBe('alive')
    expect(fileDigest(join(scene.scopeDir, 'instance.json')), 'the warm non-TTY refusal changed no registry').toBe(warmRegistry)
    expect(fileDigest(join(scene.scopeDir, 'launch.json')), 'the warm non-TTY refusal changed no launch material').toBe(warmLaunch)
    expect([...(await scene.sessionIds())].sort(), 'the warm non-TTY refusal created no Session').toEqual(warmSessions)
    await peer.type('warm-refusal-peer')
    await waitForFrame(peer, 'warm-refusal-peer', 'the warm peer stays usable after the refusal')
    await peer.press('Ctrl+U')
    await exitPublicLaunch(peer, 'warm refusal peer')
    await peer.stopHost()
  } catch (error) {
    testError = error
    throw error
  } finally {
    const teardown: Error[] = []
    for (const handle of [...launches].reverse()) {
      if (handle.closed) continue
      try {
        await handle.reclaim()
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
          'the refusal test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardown, 'the refusal test cleanup failed')
    }
  }
})

test('resumes a durable public Session through --session and -c and keeps the surviving peer after Client death', async () => {
  const scene = await createSplitProcessScene()
  const launches: PublicDaemonLaunch[] = []
  let testError: unknown
  try {
    const before = new Set(await scene.sessionIds())
    const seed = await scene.startPublicDaemon({ label: 'session-seed', backend: 'daemon' })
    launches.push(seed)
    const seedHost = seed.host
    await waitForFrame(seed, '❯', 'public session seed composer')
    const sessionId = await scene.waitForNewSessionId(before, 'public session seed')
    await seed.submit('public session seed')
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'assistant/message' && JSON.stringify(event.data ?? {}).includes('stub answer'),
      'public session seed answer')
    const seedEnd = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end' && event.data?.reason?.kind === 'completed',
      'public session seed turn end')
    const lastTurn = seedEnd.data?.turn as number
    expect(Number.isInteger(lastTurn), 'the real completed seed Turn has a numeric identity').toBe(true)
    const seedEvents = scene.sessionEvents(sessionId)?.length ?? 0
    expect(seedEvents, 'the seeded Session recorded its turn').toBeGreaterThan(0)
    await exitPublicLaunch(seed, 'public session seed launch')
    const expectedSessions = [...before, sessionId].sort()

    const full = await scene.startPublicDaemon({
      label: 'session-full-id',
      backend: 'daemon',
      args: { session: sessionId },
    })
    launches.push(full)
    await waitForFrame(full, 'public session seed', '--session full id history')
    expect(full.host?.instanceId, '--session full id reused the authenticated Host').toBe(seedHost?.instanceId)
    expect(full.host?.pid).toBe(seedHost?.pid)
    expect([...(await scene.sessionIds())].sort(), '--session full id created no Session').toEqual(expectedSessions)
    // The full-id Client just proved a normal restart of the foreground
    // owner. Reuse this exact Session for the two-peer kernel terminal proof.
    const second = await scene.startPublicDaemon({
      label: 'peer-second',
      backend: 'daemon',
      args: { session: sessionId },
    })
    launches.push(second)
    await waitForFrame(second, 'public session seed', 'the second peer opened the same Session')
    expect(second.host?.instanceId, 'both public Clients authenticate one Host').toBe(full.host?.instanceId)
    expect(second.host?.pid).toBe(full.host?.pid)
    expect((await second.kernelState()).hostState, 'the shared Host is live').toBe('alive')

    const term = await full.signalCli()
    // The Supervisor owns the strict order oracle: it samples the real kernel
    // identities immediately after TERM and refuses a same-sample or CLI-first
    // outcome itself. The Worker only consumes the recorded outcome.
    expect(term.outcome.clientTerminalWhileCliLive,
      `the real Client must be terminal while the exact CLI birth is live: ${JSON.stringify(term.outcome)}`).toBe(true)
    expect(term.outcome.order).toBe('client-terminal-while-cli-live')
    expect(term.outcome.sameSampleGone).toBe(false)
    expect(term.outcome.cliLiveBirthAtClientTerminal).toBe(full.cli?.birth)
    expect(term.outcome.clientGoneAt, 'a real Client terminal timestamp').not.toBeNull()
    expect(term.outcome.cliGoneAt, 'a real CLI terminal timestamp').not.toBeNull()
    const afterTerm = await full.kernelState()
    expect(['gone', 'reused']).toContain(afterTerm.cliState)
    expect(['gone', 'reused']).toContain(afterTerm.clientState)
    const surviving = await second.kernelState()
    expect(surviving.hostState, 'the Host survives the peer CLI TERM').toBe('alive')
    expect(surviving.clientState, 'the surviving Client stays live').toBe('alive')
    expect(surviving.hostInstanceId).toBe(full.host?.instanceId)
    await full.reclaim()
    await waitForFrame(second, 'public session seed', 'the surviving peer keeps the Session history')

    const eventBoundary = (scene.sessionEvents(sessionId) ?? []).length
    await second.submit('peer survives the detach')
    await scene.waitForSessionEvent(sessionId, eventBoundary,
      event => event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes('peer survives the detach'),
      'the surviving peer committed exactly one user prompt')
    await scene.waitForSessionEvent(sessionId, eventBoundary,
      event => event.type === 'assistant/message' && JSON.stringify(event.data ?? {}).includes('stub answer'),
      'the surviving peer completed the new Turn')
    await scene.waitForSessionEvent(sessionId, eventBoundary,
      event => event.type === 'turn/end' && event.data?.turn === lastTurn + 1,
      'the surviving peer settled the next Turn')
    await waitForFrame(second, 'peer survives the detach', 'the surviving peer painted the new prompt')
    await waitForFrameMatch(second, frame => {
      const promptAt = frame.lastIndexOf('peer survives the detach')
      const answerAt = frame.lastIndexOf('stub answer')
      return promptAt >= 0 && answerAt > promptAt
    }, 'the surviving peer painted the new answer below the new prompt')

    const newEvents = (scene.sessionEvents(sessionId) ?? []).slice(eventBoundary)
    expect(newEvents.filter(event => event.type === 'user/message'
      && JSON.stringify(event.data ?? {}).includes('peer survives the detach')),
    'the new prompt is committed exactly once').toHaveLength(1)
    expect(newEvents.filter(event => event.type === 'turn/start' && event.data?.turn === lastTurn + 1),
      'the new Turn starts exactly once').toHaveLength(1)
    expect(newEvents.filter(event => event.type === 'turn/end' && event.data?.turn === lastTurn + 1),
      'the new Turn ends exactly once').toHaveLength(1)
    expect([...(await scene.sessionIds())].sort(), 'the peer turn created no other Session').toEqual(expectedSessions)

    await exitPublicLaunch(second, 'surviving peer')

    const prefix = sessionId.slice(0, 'session-'.length + 8)
    const prefixed = await scene.startPublicDaemon({
      label: 'session-unique-prefix',
      backend: 'daemon',
      args: { session: prefix },
    })
    launches.push(prefixed)
    await waitForFrame(prefixed, 'public session seed', '--session unique prefix resumed the exact history')
    expect(prefixed.host?.instanceId, 'the unique prefix reused the authenticated Host').toBe(seedHost?.instanceId)
    expect(prefixed.host?.pid).toBe(seedHost?.pid)
    expect([...(await scene.sessionIds())].sort(), 'the unique prefix created no Session').toEqual(expectedSessions)
    await exitPublicLaunch(prefixed, 'public session unique prefix')

    // A non-unique query really keeps the Session Browser open; Escape is the
    // product's real dismissal and must not resume a Session or create one.
    const browser = await scene.startPublicDaemon({
      label: 'session-browser',
      backend: 'daemon',
      args: { session: 'session-' },
      surface: 'workspace',
    })
    launches.push(browser)
    const browserFrame = await browser.text()
    expect(browserFrame, `the real Session Browser frame (${browserFrame})`).toContain('Sessions · 1')
    expect(browserFrame, `the real Session Browser workspace row (${browserFrame})`).toContain('pi-tui')
    // Real Escape dismissal, with no blind sleeps: each step waits for the
    // actual browser composer or the next advertised Back/Close layer.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const before = await browser.text()
      await browser.press('Escape')
      let frame: string
      try {
        frame = await waitForFrameMatch(browser,
          value => value !== before
            && (value.includes('❯') || value.includes('Close [Esc]') || value.includes('Back [Esc]')),
          'the Session Browser processed Escape', 10_000)
      } catch {
        continue
      }
      if (frame.includes('❯') && !frame.includes('Close [Esc]')) break
    }
    await waitForFrame(browser, '❯', 'the Session Browser returned to a usable composer after Esc')
    expect([...(await scene.sessionIds())].sort(), 'the Session browser created no Session').toEqual(expectedSessions)
    await exitPublicLaunch(browser, 'public session browser')

    // Separate browser path for the exact seeded target: a non-unique query
    // keeps the browser open; the first Enter focuses the exact result and the
    // second opens it. The chat frame names the full Session id/history.
    const browserTarget = await scene.startPublicDaemon({
      label: 'session-browser-target',
      backend: 'daemon',
      args: { session: 'session-' },
      surface: 'workspace',
    })
    launches.push(browserTarget)
    // The current Session Browser paints interactive results with this footer;
    // the retired internal "Workspace & dates" panel title is not a contract.
    await waitForFrame(browserTarget, 'Results [Enter]', 'the Session Browser painted interactive results')
    await browserTarget.press('Enter')
    await waitForFrame(browserTarget, 'Open [Enter]', 'the Session Browser selected the exact result')
    await browserTarget.press('Enter')
    await waitForFrame(browserTarget, prefix, 'the Session Browser opened the exact seeded target')
    await waitForFrame(browserTarget, 'public session seed', 'the Session Browser opened the exact target history')
    await waitForFrame(browserTarget, '❯', 'the Session Browser opened a usable composer')
    expect([...(await scene.sessionIds())].sort(), 'the exact target browser created no Session').toEqual(expectedSessions)
    await exitPublicLaunch(browserTarget, 'public session browser target')

    const continued = await scene.startPublicDaemon({
      label: 'session-continue',
      backend: 'daemon',
      args: { continue: true },
    })
    launches.push(continued)
    await waitForFrame(continued, 'public session seed', '-c resumed the same workspace history')
    expect(continued.host?.instanceId, '-c reused the authenticated Host').toBe(seedHost?.instanceId)
    expect(continued.host?.pid).toBe(seedHost?.pid)
    expect([...(await scene.sessionIds())].sort(), '-c created no Session').toEqual(expectedSessions)
    await exitPublicLaunch(continued, 'public session continue')
    await continued.stopHost()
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
          'the public Session test failed and its Scene cleanup also failed')
      }
      throw new AggregateError(teardown, 'the public Session test cleanup failed')
    }
  }
})
