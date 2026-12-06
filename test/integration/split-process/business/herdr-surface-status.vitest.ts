/**
 * Split-process business anchor: the Client-local Herdr Pane state.
 *
 * The real Split Client spawns the controlled Herdr executable for its OWN
 * Pane; the Host receives a complete (deliberately different) Herdr
 * environment and must never spawn one. A held Host Turn reports the real Host
 * Question as blocked and returns to working and idle after the modal answer.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  herdrPaneStates,
  observeHerdrPane,
  readHerdrInvocations,
} from '../../../support/split-process-herdr.ts'
import {
  clearComposer,
  makeProjectRoot,
  waitForFrame,
} from '../../../support/split-process-skills-ui.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = makeProjectRoot(join(root, 'cwd'))
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: test failure and Scene cleanup failure`)
    }
    throw cleanupError
  }
}

test.skipIf(process.platform !== 'linux')('reports a real Host Question as blocked and returns to working and idle after answering', async () => {
  const scene = await createSplitProcessScene()
  let primaryError: unknown
  try {
    const host = await scene.startHost({ scenario: 'question', herdr: true })
    expect(host.herdr, 'the Host has no controlled Herdr fixture').not.toBeNull()
    const hostObserver = observeHerdrPane(host.herdr!)
    const client = await scene.startClient({
      label: 'herdr-question',
      ...clientDirectories(scene, 'herdr-question'),
      herdr: true,
    })
    expect(client.herdr, 'the Question Client has no controlled Herdr fixture').not.toBeNull()
    const pane = observeHerdrPane(client.herdr!)
    expect(client.ready.sessionOpen).toBe(false)

    const before = new Set(await scene.sessionIds())
    await client.submit('herdr question prompt')
    const sessionId = await scene.waitForNewSessionId(before, 'herdr Question Session')
    const call = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'tool/call' && event.data?.name === 'ask_user_question',
      'herdr Question tool/call')
    const callId = String(call.data?.callId)
    expect(callId, 'the Question has no call identity').not.toBe('')
    await pane.waitForStates(['blocked'], 'herdr Question blocked')
    // The reporter observes the logical blocked state before the modal paints;
    // the modal is the human answer seat and must be proven before typing.
    await waitForFrame(client, current => current.includes('[1] Proceed'),
      'herdr Question modal', 120_000)

    // The legal answer goes through the real modal and its review step.
    await client.type('1')
    await waitForFrame(
      client,
      current => current.includes('Review your answer before submit'),
      'herdr Question review',
      30_000,
    )
    const stateCut = herdrPaneStates(pane.invocations()).length
    await client.press('Enter')
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'question-settled' && event.sessionId === sessionId,
      'herdr Question settled through the modal')
    const result = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'tool/result' && String(event.data?.message?.toolCallId) === callId,
      'herdr Question exact tool result')
    expect(result.data?.message?.isError, 'the Question result reported an error').not.toBe(true)
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'turn/end' && event.data?.reason?.kind === 'completed',
      'herdr Question Turn completed')
    await pane.waitFor(invocations => {
      const suffix = herdrPaneStates(invocations).slice(stateCut)
      const working = suffix.indexOf('working')
      const idle = suffix.indexOf('idle')
      return working >= 0 && idle > working
    }, 'herdr Question working then idle', 120_000)
    {
      const suffix = herdrPaneStates(pane.invocations()).slice(stateCut)
      const first = suffix.find(state => state !== 'release')
      expect(first, 'the answer did not return the Pane to working').toBe('working')
      expect(suffix.indexOf('idle'), 'the completed Turn did not report idle').toBeGreaterThan(suffix.indexOf('working'))
    }

    await clearComposer(client, { label: 'herdr Question before exit' })
    await client.exitGracefully()
    await pane.waitFor(invocations =>
      herdrPaneStates(invocations).filter(state => state === 'release').length === 1,
    'herdr Question own exit release', 60_000)
    pane.assertOwnership({ paneId: client.herdr!.paneId, ppid: client.ready.businessPid })
    hostObserver.assertEmpty('the Split Host during the Question')
    await scene.stopHost(host)
    expect(readHerdrInvocations(host.herdr!.logPath),
      'the stopped Host reported a Pane').toHaveLength(0)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await disposeScene(scene, primaryError, 'Herdr Question status')
  }
})
