/**
 * Per-package extension configuration: two real npm-packed Client extension
 * packages over the official `ConfigPort.extensionConfigs` wire.
 *
 * The Client probe is a qualification-only control in the installed candidate;
 * it drives the REAL production port (read/effective/inherited/USER facts,
 * independent CAS writes and a stale refusal). The official USER patch is read
 * back as the durable sink and the canonical preferences row must stay
 * untouched.
 *
 * Evidence level: real installed candidate Host and Client, two real packed
 * third-party fixture packages, the official Config CAS and the real profile
 * document.
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parse as parseYaml } from 'yaml'
import { expect, test } from 'vitest'

import { extensionConfigRowId } from '../../../../src/domain/extension-config/row-id.ts'
import {
  createSplitProcessScene,
  type SplitProcessExtensionFixtureFacts,
  type SplitProcessHostHandle,
} from '../../../support/split-process-fixture.ts'

interface UserRow {
  id?: string
  config?: { data?: Record<string, any> }
}

function profileRows(profileDir: string): UserRow[] {
  const parsed = parseYaml(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8'))
  expect(Array.isArray(parsed), 'the active profile patch is not a row list').toBe(true)
  return parsed as UserRow[]
}

function userData(profileDir: string, rowId: string): Record<string, any> | undefined {
  return profileRows(profileDir).filter(row => row.id === rowId).at(-1)?.config?.data
}

function preferenceRows(profileDir: string): UserRow[] {
  return profileRows(profileDir).filter(row => row.id === 'pi-tui-preferences')
}

function assertInstalledCarrier(fixtures: SplitProcessExtensionFixtureFacts, name: 'a' | 'b'): {
  rowId: string
  data: Record<string, any>
} {
  const pkg = fixtures.packages[name]
  expect(pkg, `extension fixture ${name} is missing`).toBeTruthy()
  const manifest = JSON.parse(readFileSync(join(pkg!.dir, 'package.json'), 'utf8')) as Record<string, any>
  expect(manifest.name, `the installed ${name} manifest identity`).toBe(pkg!.name)
  expect(manifest.exports?.['./tui'], `the installed ${name} ./tui export`).toBeTypeOf('string')
  const patch = parseYaml(readFileSync(join(pkg!.dir, 'cordis.patch.yml'), 'utf8'))
  expect(Array.isArray(patch), `the installed ${name} bundle patch is not a row list`).toBe(true)
  const rowId = extensionConfigRowId(pkg!.name)
  const rows = (patch as Array<Record<string, any>>).flatMap(row => Array.isArray(row?.insert) ? row.insert : [])
  const carrier = rows.find(row => row?.id === rowId)
  expect(carrier, `the installed ${name} patch carries no manifest-derived carrier row`).toBeTruthy()
  expect(carrier!.name, `the ${name} carrier row target`).toBe('@xmoon76/dsh-pi-tui/extension-config')
  expect(pkg!.tuiEntry, `the installed ${name} ./tui does not resolve inside its package`).toBeTruthy()
  return { rowId, data: carrier!.config?.data }
}

test('two installed extension packages keep independent official config namespaces and a stale write is refused', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  try {
    const fixtures = await scene.installExtensionFixtures('config')
    const a = fixtures.packages.a
    const b = fixtures.packages.b
    expect(a, 'extension fixture A was not installed').toBeTruthy()
    expect(b, 'extension fixture B was not installed').toBeTruthy()
    const carrierA = assertInstalledCarrier(fixtures, 'a')
    const carrierB = assertInstalledCarrier(fixtures, 'b')
    expect(carrierA.rowId, 'the two installed packages share one carrier row').not.toBe(carrierB.rowId)
    expect(carrierA.data, 'fixture A lost its inherited document').toEqual({ label: 'alpha', limit: 3 })
    expect(carrierB.data, 'fixture B lost its inherited document').toEqual({ label: 'bravo', limit: 7 })

    const profileDir = scene.installation.profileDir
    host = await scene.startHost()
    const hostPid = host.ready.localHost?.hostPid
    expect(typeof hostPid, 'the Host has no real business PID').toBe('number')
    // The official Host boot may migrate the canonical preferences itself;
    // capture the durable rows AFTER that boot, before the Client probe.
    const preferencesBefore = JSON.stringify(preferenceRows(profileDir))

    const cwd = join(scene.workDir, 'client-config', 'cwd')
    const home = join(scene.workDir, 'client-config', 'home')
    mkdirSync(cwd, { recursive: true, mode: 0o700 })
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const client = await scene.startClient({
      label: 'extension-config-client',
      cwd,
      home,
      extensionFixture: 'config-probe',
    })
    const proof = await client.waitForRecord(record => record.op === 'extension-config-probe',
      'the real extension-config probe', 180_000)
    expect(proof.packageA, 'the probe targeted a different package A').toBe(a!.name)
    expect(proof.packageB, 'the probe targeted a different package B').toBe(b!.name)
    expect(proof.negative, 'a renamed manifest must have no readable row').toBe('unavailable')
    expect(proof.a0, 'A initial effective facts').toMatchObject({
      kind: 'ready',
      effective: { label: 'alpha', limit: 3 },
      inherited: { label: 'alpha', limit: 3 },
    })
    expect(proof.b0, 'B initial effective facts').toMatchObject({
      kind: 'ready',
      effective: { label: 'bravo', limit: 7 },
    })
    expect(proof.writeA, 'A accepted write').toBe('accepted')
    expect(proof.a1, 'A accepted readback').toMatchObject({
      effective: { label: 'probe-a', nested: { flag: true } },
    })
    expect(proof.b1, 'A write changed B').toMatchObject({
      effective: { label: 'bravo', limit: 7 },
    })
    expect(proof.writeB, 'B accepted write').toBe('accepted')
    expect(proof.b2, 'B accepted readback').toMatchObject({ effective: { limit: 11 } })
    expect(proof.a2, 'B write changed A').toMatchObject({ effective: { label: 'probe-a' } })
    expect(proof.stale, 'a stale captured revision must conflict').toBe('conflict')
    expect(proof.a3, 'the stale loser overwrote the accepted A value').toMatchObject({
      effective: { label: 'probe-a' },
    })
    expect(proof.hasUnsettledWrites, 'the port kept an unsettled write after settlement').toBe(false)

    expect(userData(profileDir, carrierA.rowId)?.label, 'the official USER patch lost A data').toBe('probe-a')
    expect(userData(profileDir, carrierA.rowId)?.nested, 'the official USER patch lost the nested A write')
      .toEqual({ flag: true })
    expect(userData(profileDir, carrierB.rowId)?.limit, 'the official USER patch lost B data').toBe(11)
    expect(JSON.stringify(preferenceRows(profileDir)), 'the canonical preferences row changed')
      .toBe(preferencesBefore)

    expect(client.ready.hostPid, 'the Client authenticated a different Host').toBe(hostPid!)
    const status = await scene.hostStatus(host)
    expect(status.localHost?.instanceId, 'the Client probe changed the Host instance')
      .toBe(client.ready.instanceId)

    await client.exitGracefully()
    await scene.stopHost(host)
    host = undefined
  } finally {
    await scene.dispose()
  }
})
