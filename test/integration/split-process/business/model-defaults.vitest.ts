/**
 * Split-process business anchor for the retired Client sessionless model
 * default: with no live Session, `/model` and `/preset` refuse explicitly
 * before opening a picker, reading a Host catalog, creating a Session or
 * writing the Host default profile.
 *
 * Each refusal is exercised by a fresh Client that has not painted that notice
 * before, so the first appearance is a command-specific post-command signal.
 * Host-side `local/3` compatibility endpoints remain covered by the Host
 * contract suites; the Client no longer triggers them.
 */

import { expect, test } from 'vitest'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createSplitProcessScene, type SplitProcessClient } from '../../../support/split-process-fixture.ts'

const REFUSAL = 'Select a workspace or session first (/sessions)'

async function waitForText(client: SplitProcessClient, text: string, label: string, timeoutMs = 120_000): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (frame.replace(/\s+/gu, ' ').includes(text)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: ${JSON.stringify(text)} never painted; tail=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

test('fresh sessionless Clients refuse /model and /preset with zero Session, catalog or default writes', async () => {
  const scene = await createSplitProcessScene()
  const opened: SplitProcessClient[] = []
  try {
    const idsBefore = await scene.sessionIds()
    const logCountBefore = scene.hostSessionLogCount()
    const host = await scene.startHost({ scenario: 'model-defaults' })
    const defaultProfile = join(scene.installation.profileDir, 'cordis.patch.yml')
    const profileBefore = existsSync(defaultProfile) ? readFileSync(defaultProfile, 'utf8') : undefined
    const cwd = join(scene.workDir, 'model-defaults-workspace')
    const modelHome = join(scene.workDir, 'model-refusal-home')
    const presetHome = join(scene.workDir, 'preset-refusal-home')
    for (const dir of [cwd, modelHome, presetHome]) mkdirSync(dir, { recursive: true, mode: 0o700 })

    const modelClient = await scene.startClient({ label: 'sessionless-model-refusal', cwd, home: modelHome })
    opened.push(modelClient)
    expect(modelClient.ready.transport).toBe('connected')
    expect(modelClient.ready.surfaceMounted).toBe(true)
    expect(modelClient.ready.sessionOpen).toBe(false)
    expect(modelClient.ready.hostPid).toBe(host.ready.localHost?.hostPid)
    await waitForText(modelClient, '❯', 'sessionless model Client composer')
    expect((await modelClient.text()).replace(/\s+/gu, ' ')).not.toContain(REFUSAL)
    await modelClient.press('Ctrl+U')
    await modelClient.type('/model')
    await modelClient.press('Enter')
    const modelFrame = await waitForText(modelClient, REFUSAL, 'sessionless /model refusal')
    expect(modelFrame).not.toContain('Models')

    const presetClient = await scene.startClient({ label: 'sessionless-preset-refusal', cwd, home: presetHome })
    opened.push(presetClient)
    expect(presetClient.ready.hostPid).toBe(host.ready.localHost?.hostPid)
    await waitForText(presetClient, '❯', 'sessionless preset Client composer')
    expect((await presetClient.text()).replace(/\s+/gu, ' ')).not.toContain(REFUSAL)
    await presetClient.press('Ctrl+U')
    await presetClient.type('/preset')
    await presetClient.press('Enter')
    const presetFrame = await waitForText(presetClient, REFUSAL, 'sessionless /preset refusal')
    expect(presetFrame).not.toContain('Agent presets')

    expect(await scene.sessionIds()).toEqual([...idsBefore])
    expect(scene.hostSessionLogCount()).toBe(logCountBefore)
    expect(existsSync(defaultProfile)).toBe(profileBefore !== undefined)
    if (profileBefore !== undefined) expect(readFileSync(defaultProfile, 'utf8')).toBe(profileBefore)

    for (const client of opened.splice(0)) {
      await client.press('Ctrl+U')
      await client.submit('/exit')
      expect(await client.close()).toEqual({ code: 0, signal: null })
    }
    await scene.stopHost(host)
  } finally {
    for (const client of opened) {
      if (!client.closed) await client.close().catch(() => undefined)
    }
    await scene.dispose()
  }
}, 180_000)
