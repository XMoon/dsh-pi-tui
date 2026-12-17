/**
 * OS-process Split smoke for Action Cards.
 *
 * A packed candidate is installed into the isolated Scene profile. The real
 * Host Loader mounts the shipped `cordis.patch.yml` rows, the scripted Host
 * answer produces an official action-card proposal, and a real PTY Client
 * renders, opens `/card`, dismisses through the official Remote, and updates
 * the `Conversation · Action cards` Host profile switch.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'
import { parse as parseYaml } from 'yaml'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
} from '../../../support/split-process-fixture.ts'

const ACTION_CARDS_NS = 'action-cards'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function selectedRow(frame: string, label: string): boolean {
  return new RegExp(`^.*> ${escapeRegExp(label)}(?:\\s|$)`, 'mu').test(frame)
}

function profileUserConfig(profileDir: string, namespace: string): Record<string, any> | undefined {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) return undefined
  const rows = parseYaml(readFileSync(patchPath, 'utf8'))
  if (!Array.isArray(rows)) return undefined
  return rows.filter(row => row?.id === namespace && row.config !== undefined).at(-1)?.config as Record<string, any> | undefined
}

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: timed out; tail=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(25)
  }
}

async function selectDownUntil(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  limit = 24,
): Promise<string> {
  for (let step = 0; step < limit; step += 1) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    await client.press('Down')
    await waitForFrame(client, next => next !== frame || predicate(next), `${label} step ${String(step)}`, 5_000)
      .catch(() => {})
  }
  const finalFrame = await client.text()
  if (predicate(finalFrame)) return finalFrame
  throw new Error(`${label}: target never selected; tail=${JSON.stringify(finalFrame.slice(-2000))}`)
}

async function leaveSettings(client: SplitProcessClient, label: string): Promise<void> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const frame = await client.text()
    if (!frame.includes('Settings ·')) return
    await client.press('Escape')
    await waitForFrame(client, next => next !== frame || !next.includes('Settings ·'), `${label} Esc ${String(attempt)}`, 5_000)
      .catch(() => {})
  }
  if ((await client.text()).includes('Settings ·')) throw new Error(`${label}: Settings did not close`)
}

test('installed Split Host and Client render, open, dismiss, and configure an Action Card', { timeout: 180_000 }, async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let testError: unknown
  try {
    const cwd = join(scene.workDir, 'action-cards-workspace')
    const home = join(scene.workDir, 'action-cards-home')
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    mkdirSync(home, { recursive: true, mode: 0o700 })
    host = await scene.startHost({ scenario: 'action-cards' })
    client = await scene.startClient({ label: 'action-cards', cwd, home })

    await waitForFrame(client, frame => frame.includes('❯'), 'composer ready', 60_000)
    await client.submit('Show the Action Card')
    const tail = await waitForFrame(
      client,
      frame => frame.includes('Split Action Card') && frame.includes('Not now'),
      'Action Card tail painted',
      60_000,
    )
    expect(tail).not.toContain('split-action-card-probe')
    expect(tail).not.toContain('```action-card')

    await client.submit('/card')
    const overlay = await waitForFrame(
      client,
      frame => frame.includes('Close [Esc]') && frame.includes('Split Action Card') && frame.includes('Not now'),
      '/card overlay',
    )
    expect(overlay).toContain('Split Action Card')
    await client.press('Escape')
    await waitForFrame(
      client,
      frame => !frame.includes('Close [Esc]') && frame.includes('Split Action Card'),
      'overlay closed',
      5_000,
    )

    await client.submit('/card dismiss')
    await waitForFrame(client, frame => frame.includes('‣ Dismissed'), 'card dismissed in the Client')
    const sessionIds = await scene.sessionIds()
    expect(sessionIds).toHaveLength(1)
    const decision = await scene.waitForSessionEvent(
      sessionIds[0]!,
      0,
      event => event.type === 'action-cards/decision' && event.data?.phase === 'dismissed',
      'durable action-cards decision',
    )
    expect(decision.data?.phase).toBe('dismissed')

    await client.submit('/settings')
    await waitForFrame(client, frame => frame.includes('Settings · Categories'), 'Settings root')
    await selectDownUntil(
      client,
      frame => selectedRow(frame, 'Conversation'),
      'Conversation category',
    )
    await client.press('Enter')
    await waitForFrame(client, frame => frame.includes('Settings · Conversation · Rows'), 'Conversation rows')
    await selectDownUntil(
      client,
      frame => selectedRow(frame, 'Action cards'),
      'Action cards row',
    )
    await client.press('Enter')
    await waitForFrame(client, frame => frame.includes('Choose value'), 'Action cards choice')
    await selectDownUntil(
      client,
      frame => selectedRow(frame, 'Off'),
      'Action cards Off candidate',
    )
    await client.press('Enter')
    const saved = await waitForFrame(
      client,
      frame => /\bSaved\b/u.test(frame) && /\bOff\b/u.test(frame),
      'Action cards saved',
      30_000,
    )
    expect(saved).toMatch(/Action cards/u)
    expect(profileUserConfig(scene.installation.profileDir, ACTION_CARDS_NS)?.enabled).toBe(false)

    await leaveSettings(client, 'action-cards client')
    await waitForFrame(client, frame => frame.includes('❯'), 'composer after Settings', 60_000)
    await client.press('Ctrl+U')
    await client.submit('/exit')
    expect(await client.close()).toEqual({ code: 0, signal: null })
    await scene.stopHost(host)
    host = undefined
  } catch (error) {
    testError = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (testError !== undefined) {
        throw new AggregateError([testError, cleanupError], 'action-cards Split test failed and cleanup also failed')
      }
      throw cleanupError
    }
  }
})
