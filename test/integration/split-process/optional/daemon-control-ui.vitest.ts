/**
 * Real packed Settings → Daemon setup journey. The only manager-changing
 * actions require explicit confirmation; declining setup leaves the live
 * Host, Client and service definition unchanged.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import { waitForFrame } from '../../../support/split-process-skills-ui.ts'

const execFileAsync = promisify(execFile)

async function runDaemonCli(scene: SplitProcessScene, verb: 'status' | 'stop'): Promise<{ stdout: string; stderr: string }> {
  const manifest = JSON.parse(readFileSync(scene.installation.anchor, 'utf8')) as {
    readonly bin?: string | Record<string, string>
  }
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.dsh
  if (typeof bin !== 'string' || bin === '') throw new Error('the installed DSH anchor carries no CLI bin entry')
  const env = { ...scene.installation.base.env }
  delete env.SPLIT_PROCESS_EXTRA_PATCH
  const result = await execFileAsync(process.execPath, [
    join(dirname(scene.installation.anchor), bin),
    '--profile', 'pi-tui', 'daemon', verb,
  ], {
    cwd: scene.installation.profileDir,
    env,
    timeout: 180_000,
    maxBuffer: 1024 * 1024,
  })
  return { stdout: String(result.stdout), stderr: String(result.stderr) }
}

async function waitForClientText(
  client: { text(): Promise<string> },
  needle: string,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text().catch(() => '')
    if (frame.includes(needle)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: current frame never showed ${JSON.stringify(needle)}; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

test.skipIf(process.platform !== 'linux')('manual Daemon setup preserves the live Host and service state when declined', async () => {
  const scene = await createSplitProcessScene()
  try {
    const launch = await scene.startPublicDaemon({ label: 'manual-daemon-setup', cols: 120, rows: 40 })
    expect(launch.surface?.marker).toBe('composer')
    const before = await launch.kernelState()
    expect(before.hostState).toBe('alive')
    expect(before.clientState).toBe('alive')
    const status = await launch.daemonStatus()
    expect(status.fields.unit).toBe('none')
    await launch.submit('/settings')
    await waitForFrame(launch, frame => frame.includes('Settings · Categories'), 'Settings categories')
    await launch.press('Down')
    await waitForFrame(launch, frame => frame.includes('> Host'), 'Host category')
    await launch.press('Enter')
    await waitForFrame(launch, frame => frame.includes('> Daemon setup'), 'manual setup row')
    await launch.press('s')
    await waitForFrame(launch, frame => frame.includes('Service: Not installed') && frame.includes('> Later'), 'manual setup safe default')
    await launch.press('Enter')
    await waitForFrame(launch, frame => frame.includes('Settings · Host') && !frame.includes('Service: Not installed'), 'Later returns to Settings')
    await launch.press('s')
    await waitForFrame(launch, frame => frame.includes('Service: Not installed') && frame.includes('> Later'), 'reopened manual setup')
    await launch.press('Up')
    await waitForFrame(launch, frame => frame.includes('> Keep current setup'), 'explicit keep selection')
    await launch.press('Enter')
    await waitForFrame(launch, frame => frame.includes('Settings · Host') && !frame.includes('Service: Not installed'), 'Keep returns to Settings')
    const after = await launch.kernelState()
    expect(after.hostPid).toBe(before.hostPid)
    expect(after.hostBirth).toBe(before.hostBirth)
    expect(after.hostInstanceId).toBe(before.hostInstanceId)
    expect(after.clientPid).toBe(before.clientPid)
    expect(after.hostState).toBe('alive')
    expect(after.clientState).toBe('alive')
    expect((await launch.daemonStatus()).fields.unit).toBe('none')
    await launch.press('Escape')
    await waitForFrame(launch, frame => frame.includes('Settings · Categories'), 'Settings categories restored')
    await launch.press('Escape')
    await waitForFrame(launch, frame => !frame.includes('Settings ·') && frame.includes('❯'), 'composer restored')
    await launch.type('setup-kept-composer')
    await waitForFrame(launch, frame => frame.includes('setup-kept-composer'), 'composer accepts input')
    await launch.press('Ctrl+U')
    await launch.submit('/exit')
    expect((await launch.waitForExit(120_000)).code).toBe(0)
    await launch.close()
    await launch.stopHost()
  } finally {
    await scene.dispose()
  }
})

test('a waiting Client exits nonzero with manual recovery guidance after daemon stop leaves no successor Host', async () => {
  const scene = await createSplitProcessScene()
  let client: Awaited<ReturnType<SplitProcessScene['startClient']>> | undefined
  let primary: unknown
  try {
    const before = new Set(await scene.sessionIds())
    const host = await scene.startHost({ scenario: 'long-turn' })
    const clientRoot = join(scene.workDir, 'clients', 'daemon-stop-wait-client')
    const home = join(clientRoot, 'home')
    const cwd = join(clientRoot, 'cwd')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    client = await scene.startClient({
      label: 'daemon-stop-wait-client',
      home,
      cwd,
      cols: 120,
      rows: 40,
      terminal: 'host-stop-disconnect',
    })
    await waitForClientText(client, '❯', 'waiting Client composer')
    const prompt = 'daemon stop wait proof prompt'
    await client.submit(prompt)
    const sessionId = await scene.waitForNewSessionId(before, 'waiting Client activated Session')
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'user/message' && JSON.stringify(event.data ?? {}).includes(prompt),
      'waiting Client committed prompt')
    await waitForClientText(client, 'long-turn started', 'waiting Client held deterministic turn')
    expect(host.holdReleasePath, 'long-turn Host has no release barrier').toBeTypeOf('string')
    writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'waiting Client settled Turn')
    await waitForClientText(client, 'long-turn answer 1', 'waiting Client painted completed answer')

    const stopped = await runDaemonCli(scene, 'stop')
    expect(stopped.stdout, 'official daemon stop output').toMatch(/^host=stopped$/mu)
    expect(existsSync(join(scene.scopeDir, 'instance.json')), 'daemon stop left its registry').toBe(false)
    expect(existsSync(join(scene.scopeDir, 'launch.json')), 'daemon stop left its launch material').toBe(false)

    const exit = await client.waitForExit(90_000)
    expect(exit.code, 'waiting Client exit code').not.toBe(0)
    expect(exit.signal, 'waiting Client exit signal').toBeNull()
    const terminalText = await client.text()
    expect(terminalText, 'waiting Client names the committed Session').toContain(`Session: ${sessionId}`)
    expect(terminalText, 'waiting Client names the actual Profile').toContain('Profile: pi-tui')
    expect(terminalText, 'waiting Client states the unavailable automatic recovery').toContain(
      'Automatic recovery: unavailable — no successor Host became available within 60s.')
    expect(terminalText, 'waiting Client states the public resume command can start a Host').toContain(
      'Resume the session manually (this public command can start a Host):')
    expect(terminalText, 'waiting Client gives the exact resume command').toContain(
      `dsh --profile pi-tui --session ${sessionId}`)
    expect(terminalText, 'waiting Client locates its private incident file').toMatch(
      /Client diagnostics: \$DSH_HOME\/logs\/pi-tui-client\/startup-[0-9a-f-]+\.log/u)
    expect(terminalText, 'waiting Client exposes no retired backend guidance').not.toContain('DSH_PI_TUI_BACKEND=direct')
    await client.close()
    client = undefined
    await scene.stopHost(host)
    expect(existsSync(join(scene.scopeDir, 'instance.json')), 'Client exit recreated a registry').toBe(false)
    expect(existsSync(join(scene.scopeDir, 'launch.json')), 'Client exit recreated launch material').toBe(false)
    expect(await scene.sessionIds(), 'Client exit created another Session').toEqual([sessionId])
  } catch (error) {
    primary = error
    throw error
  } finally {
    if (client !== undefined) {
      try {
        await client.close()
      } catch (cleanupError) {
        primary = primary === undefined
          ? cleanupError
          : new AggregateError([primary, cleanupError], 'daemon stop wait case and its cleanup both failed')
      }
    }
    await scene.dispose().catch((cleanupError: unknown) => {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'daemon stop wait test and Scene cleanup both failed')
      }
      throw cleanupError
    })
  }
})
