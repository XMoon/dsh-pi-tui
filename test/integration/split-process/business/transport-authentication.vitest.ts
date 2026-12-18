/**
 * Split-process business qualification: the real authenticated Host transport,
 * the official HTTP/WebSocket admission fence, Workspace Remote ownership and
 * the qualification Client transport lifecycle.
 */

import { readFileSync, statSync } from 'node:fs'
import { expect, test } from 'vitest'
import { readScopeFiles } from '../../../support/split-process-authentication.ts'
import { createSplitProcessScene } from '../../../support/split-process-fixture.ts'

function expectSameBytes(actualPath: string, expected: Buffer, label: string): void {
  const actual = readFileSync(actualPath)
  expect(actual.length === expected.length && actual.equals(expected), `${label}: the bytes changed`).toBe(true)
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

interface PrivateFileSnapshot {
  bytes: Buffer
  mode: number
}

function savePrivateFile(path: string): PrivateFileSnapshot {
  return { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 }
}

test('settles qualification Client startup and exit failures without taking down the authenticated Host', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  try {
    const host = await scene.startHost()
    const files = readScopeFiles(scene.installation.dshHome, scene.scope.scopeId)
    const registrySnapshot = savePrivateFile(files.registryPath)
    const launchSnapshot = savePrivateFile(files.launchPath)
    const hostPid = host.ready.localHost.hostPid
    const hostInstanceId = host.ready.localHost.instanceId
    const assertHostUnchanged = async (): Promise<void> => {
      const status = await scene.hostStatus(host)
      expect(status.localHost.hostPid).toBe(hostPid)
      expect(status.localHost.instanceId).toBe(hostInstanceId)
      expect(status.services.piTuiHostReady).toBe(true)
    }
    const runFailureClient = async (
      mode: 'omit-cookie' | 'startup-fatal' | 'bootstrap-failure',
      expectedCode: string | null,
    ): Promise<Record<string, any>> => {
      const [client] = await scene.startQualificationClients({ mode })
      const failure = await scene.waitEntryRecord(client!, { m4a0: 'failure' })
      if (expectedCode !== null) expect(failure.code).toBe(expectedCode)
      const terminal = await scene.finishEntry(client!)
      expect(terminal.exit).toEqual({ code: 1, signal: null })
      await assertHostUnchanged()
      const facts = await scene.entryRecordFacts(client!)
      expect(facts.records.some(record => record.m4a0 === 'ready')).toBe(false)
      const failureRecords = facts.records.filter(record => record.m4a0 === 'failure')
      const cleanupRecords = facts.records.filter(record => record.m4a0 === 'cleanup')
      const cleanupFailures = facts.records.filter(record => record.m4a0 === 'cleanup-failure')
      expect(failureRecords, `${mode}: exactly one failure record`).toHaveLength(1)
      expect(cleanupRecords, `${mode}: exactly one completed cleanup record`)
        .toHaveLength(1)
      expect(cleanupRecords[0]?.status, `${mode}: the cleanup outcome is not completed`).toBe('completed')
      expect(cleanupFailures, `${mode}: cleanup-failure cannot be treated as clean success`).toHaveLength(0)
      return { failure, terminal }
    }

    await runFailureClient('omit-cookie', 'HOST_UNRESPONSIVE')
    await runFailureClient('startup-fatal', 'HOST_IDENTITY_MISMATCH')
    const bootstrap = await runFailureClient('bootstrap-failure', null)
    expect(bootstrap.failure.phase).toBe('after-context')
    expect(bootstrap.failure.activeWrappers).toBe(0)
    expect(bootstrap.failure.liveSockets).toBe(0)
    const bootstrapRecords = bootstrap.terminal.records as Record<string, any>[]
    expect(bootstrapRecords.some(record => record.m4a0 === 'cleanup' && record.status === 'completed')).toBe(true)
    expect(bootstrapRecords.some(record => record.m4a0 === 'cleanup-failure')).toBe(false)

    // The real installed Client bootstrap chunk drifts; the Client still
    // authenticates to the SAME Host because buildId is not a Client gate.
    const drift = await scene.setInstallationFault('client-bootstrap-drift')
    try {
      expect(drift.buildIdAfter).not.toBe(drift.buildIdBefore)
      const [drifted] = await scene.startQualificationClients({ mode: 'client-bootstrap-drift' })
      const driftedReady = await scene.waitEntryRecord(drifted!, { m4a0: 'ready' })
      expect(driftedReady.transport).toBe('connected')
      expect(driftedReady.host.instanceId).toBe(hostInstanceId)
      expect(driftedReady.host.hostPid).toBe(hostPid)
      const driftedExit = await scene.finishEntry(drifted!)
      expect(driftedExit.exit).toEqual({ code: 0, signal: null })
      await assertHostUnchanged()
    } finally {
      await scene.restoreInstallation()
    }
    expectSameBytes(files.registryPath, registrySnapshot.bytes, 'the restored registry')
    expectSameBytes(files.launchPath, launchSnapshot.bytes, 'the restored launch')

    // Exact owned qualification Client signals: SIGKILL and SIGTERM are
    // different terminals and never take the Host down.
    const [killed] = await scene.startQualificationClients({ mode: 'attach' })
    await scene.waitEntryRecord(killed!, { m4a0: 'ready' })
    await scene.signalEntry(killed!, 'SIGKILL')
    const killedTerminal = await scene.finishEntry(killed!)
    expect(killedTerminal.outcome).toBe('signal')
    expect(killedTerminal.exit).toEqual({ code: null, signal: 'SIGKILL' })
    await assertHostUnchanged()

    const [terminated] = await scene.startQualificationClients({ mode: 'attach' })
    await scene.waitEntryRecord(terminated!, { m4a0: 'ready' })
    await scene.signalEntry(terminated!, 'SIGTERM')
    const terminatedTerminal = await scene.finishEntry(terminated!)
    expect(terminatedTerminal.outcome).toBe('signal')
    expect(terminatedTerminal.exit).toEqual({ code: 0, signal: null })
    const terminatedRecords = await scene.entryRecords(terminated!)
    expect(terminatedRecords.some(record => record.m4a0 === 'failure')).toBe(false)
    await assertHostUnchanged()

    // Final liveness readback, then the normal Host stop.
    const [finalClient] = await scene.startQualificationClients({ mode: 'attach' })
    const finalReady = await scene.waitEntryRecord(finalClient!, { m4a0: 'ready' })
    expect(finalReady.host.instanceId).toBe(hostInstanceId)
    expect(finalReady.transport).toBe('connected')
    await scene.finishEntry(finalClient!)
    await assertHostUnchanged()
    await scene.stopHost(host)
    await scene.assertEntrySeatsFree()
  } catch (error) {
    testError = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (testError !== undefined) {
        throw new AggregateError([testError, asError(cleanupError)],
          'the qualification Client lifecycle test failed and its Scene cleanup also failed')
      }
      throw new AggregateError([asError(cleanupError)],
        'the qualification Client lifecycle test passed but its Scene cleanup failed')
    }
  }
})
