import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

async function disposeScene(scene: SplitProcessScene, primary: unknown, label: string): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], `${label}: the business test and its Scene cleanup both failed`)
    }
    throw cleanupError
  }
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

async function exitChat(client: SplitProcessClient, label: string, from = ''): Promise<void> {
  if (!client.closed) await client.exitGracefully(from)
  const facts = await client.close()
  expect(facts.code, `${label}: exit code`).toBe(0)
  expect(facts.signal, `${label}: exit signal`).toBeNull()
}

function assertClientHost(client: SplitProcessClient, host: SplitProcessHostHandle): void {
  expect(client.ready.hostPid).toBe(host.ready.localHost.hostPid)
  expect(client.ready.instanceId).toBe(host.ready.localHost.instanceId)
  expect(client.ready.scopeId).toBe(host.ready.localHost.scopeId)
  expect(client.ready.buildId).toBe(host.ready.localHost.buildId)
}

test('stops a surface in each declared pre-ready window', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let primary: unknown
  try {
    host = await scene.startHost()
    for (const stage of ['domain', 'surface', 'loader-gate', 'before-start'] as const) {
      const stopped = await scene.startClientStop({
        label: `stop-${stage}`, ...clientDirectories(scene, `stop-${stage}`), startupStop: stage,
      })
      expect(stopped.stage).toBe(stage)
      expect(stopped.pid).toBeTypeOf('number')
      expect(stopped.birth).toBeTypeOf('string')
      expect(stopped.hostPid).toBe(host.ready.localHost.hostPid)
      expect(stopped.hostInstanceId).toBe(host.ready.localHost.instanceId)
      expect(stopped.exit).toEqual({ code: 0, signal: null })
      expect(stopped.terminal).toEqual({ kind: 'native', code: 0, signal: null })

      const reuse = await scene.startClient({
        label: `reuse-${stage}`, ...clientDirectories(scene, `reuse-${stage}`),
      })
      expect(reuse.ready.surfaceMounted).toBe(true)
      assertClientHost(reuse, host)
      await exitChat(reuse, `reuse-${stage}`)
      expect((await scene.hostStatus(host)).localHost.instanceId).toBe(host.ready.localHost.instanceId)
    }
    await scene.stopHost(host)
    host = undefined
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary, 'pre-ready stop windows')
  }
})
