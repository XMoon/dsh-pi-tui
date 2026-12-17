/**
 * Split-process business anchor for the retired Client sessionless model
 * default: with no live Session, `/model` and `/preset` refuse explicitly
 * before opening a picker, reading a Host catalog, creating a Session or
 * writing the Host default profile.
 *
 * Host-side `local/3` compatibility endpoints remain covered by the Host
 * contract suites; the Client no longer triggers them.
 */

import { expect, test } from 'vitest'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { createSplitProcessScene, type SplitProcessClient } from '../../../support/split-process-fixture.ts'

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

test('a sessionless Client refuses /model and /preset with zero Session, catalog or default writes', async () => {
  const scene = await createSplitProcessScene()
  try {
    const idsBefore = await scene.sessionIds()
    const logCountBefore = scene.hostSessionLogCount()
    const defaultProfile = join(scene.installation.profileDir, 'cordis.patch.yml')
    const profileBefore = existsSync(defaultProfile)
    const host = await scene.startHost({ scenario: 'model-defaults' })
    const cwd = join(scene.workDir, 'model-defaults-workspace')
    const home = join(scene.workDir, 'model-defaults-refusal-home')
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const client = await scene.startClient({ label: 'sessionless-model-preset-refusal', cwd, home })
    try {
      expect(client.ready.transport).toBe('connected')
      expect(client.ready.surfaceMounted).toBe(true)
      expect(client.ready.sessionOpen).toBe(false)
      expect(client.ready.hostPid).toBe(host.ready.localHost?.hostPid)

      await client.press('Ctrl+U')
      await client.type('/model')
      await client.press('Enter')
      const modelFrame = await waitForText(client, 'Select a workspace or session first (/sessions)', 'sessionless /model refusal')
      expect(modelFrame).not.toContain('Models')

      await client.press('Ctrl+U')
      await client.type('/preset')
      await client.press('Enter')
      const presetFrame = await waitForText(client, 'Select a workspace or session first (/sessions)', 'sessionless /preset refusal')
      expect(presetFrame).not.toContain('Agent presets')

      expect(await scene.sessionIds()).toEqual([...idsBefore])
      expect(scene.hostSessionLogCount()).toBe(logCountBefore)
      expect(existsSync(defaultProfile)).toBe(profileBefore)
      await client.press('Ctrl+U')
      await client.submit('/exit')
      expect(await client.close()).toEqual({ code: 0, signal: null })
    } finally {
      if (!client.closed) await client.close()
    }
    await scene.stopHost(host)
  } finally {
    await scene.dispose()
  }
}, 180_000)
