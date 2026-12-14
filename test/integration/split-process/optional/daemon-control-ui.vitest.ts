/**
 * Real packed Settings → Daemon setup journey. The only manager-changing
 * actions require explicit confirmation; declining setup leaves the live
 * Host, Client and service definition unchanged.
 */
import { expect, test } from 'vitest'
import { createSplitProcessScene } from '../../../support/split-process-fixture.ts'
import { waitForFrame } from '../../../support/split-process-skills-ui.ts'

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
    await waitForFrame(launch, frame => frame.includes('Daemon works without installing') && frame.includes('> Later'), 'manual setup safe default')
    await launch.press('Enter')
    await waitForFrame(launch, frame => frame.includes('Settings · Host') && !frame.includes('Daemon works without installing'), 'Later returns to Settings')
    await launch.press('s')
    await waitForFrame(launch, frame => frame.includes('> Later'), 'reopened manual setup')
    await launch.press('Up')
    await waitForFrame(launch, frame => frame.includes('> Keep current setup'), 'explicit keep selection')
    await launch.press('Enter')
    await waitForFrame(launch, frame => frame.includes('Settings · Host') && !frame.includes('Daemon works without installing'), 'Keep returns to Settings')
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
