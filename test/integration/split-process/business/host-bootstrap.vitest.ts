/**
 * Split-process business qualification: real installed Host bootstrap,
 * admission, startup refusals, artifact recovery and stop windows.
 *
 * Every test creates ONE real Supervisor Scene, installs the immutable packed
 * candidate and drives the product's own installed entries. The Worker holds no
 * process handle and never signals a bare PID; the Supervisor owns every child
 * and its exact kernel identity.
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  assertKernelBirthTerminal,
  assertPublishedHostMatchesKernel,
  assertClientHostMatchesPublished,
  exchangeCookie,
  readAuthenticatedIdentity,
  readScopeFiles,
} from '../../../support/split-process-authentication.ts'
import {
  createSplitProcessScene,
  type IdentityWitnessHandle,
  type QualificationClientHandle,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/** The one authenticated identity chain of the current published Host. */
async function assertAuthenticatedCurrentHost(scene: SplitProcessScene, host: SplitProcessHostHandle): Promise<void> {
  const files = readScopeFiles(scene.installation.dshHome, scene.scope.scopeId)
  expect(files.registry.hostPid).toBe(host.ready.localHost.hostPid)
  expect(files.registry.instanceId).toBe(host.ready.localHost.instanceId)
  assertPublishedHostMatchesKernel(files.registry as never, 'the published registry')
  assertPublishedHostMatchesKernel(host.ready.localHost as never, 'the ready record')
  expect(files.registryMode).toBe(0o600)
  expect(files.launchMode).toBe(0o600)
  const cookie = await exchangeCookie(host.ready.localHost.origin, files.launch)
  const identity = await readAuthenticatedIdentity(host.ready.localHost.origin, cookie, 'the authenticated identity')
  expect(identity.status).toBe(200)
  assertClientHostMatchesPublished(identity.identity as never, files.registry as never, 'the authenticated identity')
}

function scopeScratchSet(dshHome: string, scopeId: string): string[] {
  const scopeDir = join(dshHome, 'run', 'dsh-pi-tui', scopeId)
  if (!existsSync(scopeDir)) return []
  return readdirSync(scopeDir).filter(name => name.startsWith('host-scratch-')).sort()
}

test('reports Host boot and scratch cleanup failures without claiming readiness or clean shutdown', async () => {
  const scene = await createSplitProcessScene()
  let testError: unknown
  try {
    // (a) A real stale registry from a SIGKILLed authenticated Host, then a
    // missing installed bootstrap chunk on the SAME profile.
    const staleHost = await scene.startHost()
    await assertAuthenticatedCurrentHost(scene, staleHost)
    const registryPath = join(scene.scopeDir, 'instance.json')
    expect(existsSync(registryPath)).toBe(true)
    await scene.request('SIGNAL_ENTRY', { entryId: staleHost.entryId, signal: 'SIGKILL' }, 60_000)
    const staleTerminal = await scene.finishEntry(staleHost)
    expect(staleTerminal.exit).toEqual({ code: null, signal: 'SIGKILL' })
    expect(existsSync(registryPath)).toBe(true)

    const bootFault = await scene.setInstallationFault('host-bootstrap-absent')
    expect(bootFault.fault).toBe('host-bootstrap-absent')
    expect(existsSync(bootFault.target)).toBe(false)
    const [bootAttempt] = await scene.startHostAttempts({ mode: 'host-bootstrap-absent' })
    const bootFailure = await scene.waitEntryRecord(bootAttempt, { m4a0: 'failure' })
    expect(bootFailure.phase).toBe('after-boot')
    const bootTerminal = await scene.finishEntry(bootAttempt)
    expect(bootTerminal.exit).toEqual({ code: 1, signal: null })
    const bootRecords = await scene.entryRecords(bootAttempt)
    expect(bootRecords.some(record => record.m4a0 === 'ready')).toBe(false)
    expect(bootRecords.some(record => record.m4a0 === 'cleanup' && record.status === 'completed')).toBe(true)
    expect(bootRecords.some(record => record.m4a0 === 'cleanup-failure')).toBe(false)
    await scene.restoreInstallation()
    expect(existsSync(bootFault.target)).toBe(true)

    // (b) A real scratch-removal failure during the official shutdown.
    const scratchBefore = scopeScratchSet(scene.installation.dshHome, scene.scope.scopeId)
    const [scratchAttempt] = await scene.startHostAttempts({ mode: 'scratch-removal-failure' })
    await scene.waitEntryRecord(scratchAttempt, { m4a0: 'ready' })
    const scratchTerminal = await scene.finishEntry(scratchAttempt)
    expect(scratchTerminal.outcome).toBe('cleanup-failure')
    expect(scratchTerminal.step).toBe('scratch-remove')
    expect(scratchTerminal.exit).toEqual({ code: 1, signal: null })
    const scratchRecords = await scene.entryRecords(scratchAttempt)
    expect(scratchRecords.some(record => record.m4a0 === 'cleanup-failure' && record.step === 'scratch-remove')).toBe(true)
    expect(scratchRecords.some(record => record.m4a0 === 'cleanup' && record.status === 'completed')).toBe(false)
    // The fault leaves its own scratch for diagnosis; no OTHER scratch changed.
    for (const entry of scratchBefore) expect(existsSync(join(scene.scopeDir, entry))).toBe(true)
    await scene.assertEntrySeatsFree()

    // (c) The pre-profile Host failure through the real Client discovery path.
    const preProfileScratch = scopeScratchSet(scene.installation.dshHome, scene.scope.scopeId)
    const [preProfileClient] = await scene.startQualificationClients({ mode: 'discover-with-pre-profile-failure' })
    const preProfileFailure = await scene.waitEntryRecord(preProfileClient, { m4a0: 'failure' })
    expect(preProfileFailure.code).toBe('HOST_START_TIMEOUT')
    const preProfileTerminal = await scene.finishEntry(preProfileClient)
    expect(preProfileTerminal.exit).toEqual({ code: 1, signal: null })
    expect(scopeScratchSet(scene.installation.dshHome, scene.scope.scopeId)).toEqual(preProfileScratch)
    expect(existsSync(registryPath)).toBe(false)

    // The failure history does not poison a later legal start on this profile.
    const recovered = await scene.startHost()
    await assertAuthenticatedCurrentHost(scene, recovered)
    await scene.stopHost(recovered)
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
          'the Host failure-classification test failed and its Scene cleanup also failed')
      }
      throw new AggregateError([asError(cleanupError)],
        'the Host failure-classification test passed but its Scene cleanup failed')
    }
  }
})

test('compensates a failed finalization without leaking a live Client or witness', async () => {
  const scene = await createSplitProcessScene()
  let client: QualificationClientHandle | undefined
  let witness: IdentityWitnessHandle | undefined
  let finalizeRequested = false
  let primaryError: unknown
  try {
    const host = await scene.startHost()
    await scene.setInstallationFault('client-bootstrap-drift')
    ;[client] = await scene.startQualificationClients({ mode: 'client-bootstrap-drift' })
    await scene.waitEntryRecord(client!, { m4a0: 'ready' })
    witness = await scene.startIdentityWitness('live-non-host')

    // The real ordinary stop path must refuse BEFORE officialStopHost while
    // the drift Client is still attached, and the same Host must still be live
    // afterwards. This is the boundary dispose actually reaches on a failed
    // assertion.
    await expect(scene.request('STOP_HOST', { hostId: host.hostId }, 60_000))
      .rejects.toThrow(/qualification Client|live or un-finished/u)
    await assertAuthenticatedCurrentHost(scene, host)

    // The Worker owns no ordinary Client here; the live qualification Client,
    // witness and mutation must still make FINALIZE fail.
    finalizeRequested = true
    const failure = await scene.request('FINALIZE', { clientsClosed: true }, 240_000)
      .then(() => undefined, error => asError(error))
    expect(failure, 'a finalization with live qualification state must fail').toBeDefined()
    const exit = await scene.waitSupervisorExit()
    expect(exit, 'a failed FINALIZE must exit 1 with no signal').toEqual({ code: 1, signal: null })

    const receipt = await scene.readSupervisorReceipt()
    expect(receipt.phase).toBe('NOT_QUIESCED')
    expect(receipt.compensation?.attempted, 'failed FINALIZE did not run compensation').toBe(true)
    expect(receipt.compensation?.completed, 'the joined compensation did not complete').toBe(true)
    expect(receipt.cleanup?.sceneRootRemoved, 'a failed finalization must preserve its evidence root').toBe(false)
    expect(receipt.cleanup?.hostSeatFree, 'the Host seat was not proven free').toBe(true)
    expect(receipt.cleanup?.qualificationSeatFree, 'the qualification seat was not proven free').toBe(true)
    expect(receipt.installationMutation, 'the installed-copy mutation was not restored').toBeUndefined()
    expect((receipt.hosts ?? []).every((entry: Record<string, any>) => entry.exited === true), 'a Host entry is still live').toBe(true)
    const clientFacts = (receipt.qualificationClients ?? []).find((entry: Record<string, any>) => entry.entryId === client!.entryId)
    const witnessFacts = (receipt.qualificationHelpers ?? []).find((entry: Record<string, any>) => entry.entryId === witness!.entryId)
    expect(clientFacts?.exited, 'the qualification Client was not reclaimed').toBe(true)
    expect(witnessFacts?.exited, 'the identity witness was not reclaimed').toBe(true)
    assertKernelBirthTerminal(client!.pid, client!.birth ?? undefined, 'the abandoned qualification Client')
    assertKernelBirthTerminal(witness!.pid, witness!.birth, 'the abandoned identity witness')
    expect(existsSync(scene.workDir), 'the failed-finalization evidence root was removed').toBe(true)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (!finalizeRequested) {
      try {
        await scene.dispose()
      } catch (cleanupError) {
        if (primaryError !== undefined) {
          throw new AggregateError([asError(primaryError), asError(cleanupError)],
            'the failed-finalization setup failed and its Scene cleanup also failed')
        }
        throw cleanupError
      }
    }
  }
})

test.skipIf(process.env.SPLIT_VITEST_PUBLIC_AUTHORITY_CONTROL !== '1')(
  'rejects unproven native public process observations',
  async () => {
    const scene = await createSplitProcessScene()
    try {
      const facts = await scene.runPublicAuthorityControl()
      expect(facts.platform).toBe(process.platform)
      expect(facts.negative.wrongBirth).toBe('birth-mismatch')
      expect(facts.negative.wrongEntry).toBe('canonical-entry-mismatch')
      expect(facts.negative.wrongHome).toBe('dsh-home-mismatch')
      expect(facts.negative.wrongProfile).toBe('split-process-profile-mismatch')
      expect(facts.negative.wrongAnchor).toBe('split-process-dsh-anchor-mismatch')
      expect(facts.negative.wrongTty).toBe('tty-mismatch')
      expect(facts.negative.missingEnv).toBe('env-missing')
      expect(facts.negative.duplicateEnv).toBe('DUPLICATE_ENV_KEY')
      expect(facts.negative.malformedEnv).toBe('MALFORMED_ENV_ITEM')
      expect(facts.negative.goneChild).toBe('gone')
      expect(facts.negative.goneArgv).toBe('gone')
      expect(facts.negative.unknownRead).toMatch(/unknown/iu)
      expect(facts.registry.present).toBe('present')
      expect(facts.registry.absent).toBe('absent')
      expect(facts.registry.unknown).toBe('unknown')
      expect(facts.enumeration.after.count).toBeGreaterThan(facts.enumeration.before.count)
      expect(facts.signalAdmission.positive).toBe('passed')
      expect(facts.signalAdmission.wrongBirth).toMatch(/birth|replaced/iu)
      expect(facts.signalAdmission.gone).toMatch(/gone/iu)
      expect(facts.signalAdmission.signalsSent).toBe(0)
      expect(facts.cleanup.helpersTerminal).toBe(true)
      expect(facts.cleanup.terminationProblems).toEqual([])
      expect(facts.sentinel.after).toBe(facts.sentinel.birth)
      expect(facts.cleanup.sentinelGone).toBe(true)
      expect(facts.cleanup.leaked).toBe(0)
      expect(facts.cleanup.unknown).toBe(0)
      expect(facts.cleanup.unregistered).toEqual([])
      expect(facts.cleanup.closeErrors).toEqual([])
      if (process.platform === 'darwin') {
        expect(facts.probe.bsdBytes).toBe(136)
        expect(facts.probe.procargs.querySize).toBe(facts.probe.procargs.used)
        expect(facts.probe.procargs.used).toBeGreaterThan(0)
      }
    } finally {
      await scene.dispose()
    }
  },
)

const ownershipRefusalProbe = process.env.SPLIT_VITEST_PROCESS_PROBE_POINT === 'public-daemon-ownership-refused'

test.skipIf(!ownershipRefusalProbe)(
  'refuses an unproven public Host ownership signal and compensates truthfully',
  async () => {
    const scene = await createSplitProcessScene()
    const launch = await scene.startPublicDaemon({
      label: 'ownership-refusal',
      backend: 'daemon',
    })
    expect(launch.ready).toBe(true)
    expect(launch.host).not.toBeNull()
    await scene.report('public-daemon-ownership-refused-ready', {
      workerPid: process.pid,
      launchId: launch.launchId,
      hostPid: launch.host?.pid,
      hostBirth: launch.host?.birth,
      instanceId: launch.host?.instanceId,
      cliPid: launch.cli?.pid,
      clientPid: launch.client?.pid,
    })
    // The external probe kills this Worker after it observed the live public
    // launch. Reaching this timer without a kill means the probe failed.
    await new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('public-daemon-ownership-refused: no external Worker kill arrived')), 180_000)
    })
  },
)
