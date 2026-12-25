/**
 * Installed-package Split-process proof for Native Client Host Schedule.
 *
 * REAL: the packed `@xmoon76/dsh-pi-tui/native-client` entry, a real Host/Client
 * over local/3, the official generated `schedule` namespace, Host storage, a
 * real delivery receipt and a created Session. ABSENT: a physical terminal.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import type {
  NativeAttachOptions,
  NativeClient,
  NativeScheduleCatalogEntry,
} from '../../../../src/app/remote-process/native-client.ts'

function preserveNativeEnvironment(): () => void {
  const saved = {
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    SPLIT_PROCESS_DSH_ANCHOR: process.env.SPLIT_PROCESS_DSH_ANCHOR,
  }
  return () => {
    if (saved.HOME === undefined) delete process.env.HOME
    else process.env.HOME = saved.HOME
    if (saved.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.DSH_HOME
    if (saved.SPLIT_PROCESS_DSH_ANCHOR === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = saved.SPLIT_PROCESS_DSH_ANCHOR
  }
}

function installEnv(scene: SplitProcessScene): void {
  process.env.HOME = scene.installation.base.env.HOME
  process.env.DSH_HOME = scene.installation.dshHome
  process.env.SPLIT_PROCESS_DSH_ANCHOR = scene.installation.anchor
}

async function loadInstalledNative(scene: SplitProcessScene): Promise<{
  readonly attach: (options: NativeAttachOptions) => Promise<NativeClient>
}> {
  installEnv(scene)
  const entry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
  expect(existsSync(entry), `installed Native entry is absent: ${entry}`).toBe(true)
  const module = await import(pathToFileURL(entry).href) as {
    attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
  }
  return { attach: module.attachNativeClient }
}

async function attach(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>,
): Promise<NativeClient> {
  return await attachNativeClient({
    dshAnchor: scene.installation.anchor,
    profile: 'pi-tui',
    expectedScopeId: scene.scope.scopeId,
    expectedInstanceId: host.ready.localHost.instanceId,
  })
}

function summarize(result: { readonly kind: string; readonly code?: string }): string {
  return JSON.stringify({ kind: result.kind, ...result.code === undefined ? {} : { code: result.code } })
}

function committedEntry(
  result: { readonly kind: string; readonly value?: NativeScheduleCatalogEntry; readonly code?: string },
  label: string,
): NativeScheduleCatalogEntry {
  expect(result.kind, `${label}: ${summarize(result)}`).toBe('committed')
  if (result.kind !== 'committed' || result.value === undefined) throw new Error(`${label}: ${summarize(result)}`)
  return result.value
}

function revisionOf(entry: NativeScheduleCatalogEntry): string {
  expect(typeof entry.updatedAt, 'the Host returns the real updatedAt revision').toBe('string')
  return entry.updatedAt as string
}

function rejectedCode(result: { readonly kind: string; readonly code?: string }, label: string): string {
  expect(result.kind, `${label}: ${summarize(result)}`).toBe('rejected')
  if (result.kind !== 'rejected') throw new Error(`${label}: ${summarize(result)}`)
  return result.code ?? ''
}

test('installed Native Client manages Host schedules through the real split wire', { timeout: 900_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let client: NativeClient | undefined
  try {
    const { attach: attachNativeClient } = await loadInstalledNative(scene)
    const host = await scene.startHost()
    installEnv(scene)
    client = await attach(scene, host, attachNativeClient)

    const limits = await client.readScheduleDeliveryLimits()
    expect(limits.kind, summarize(limits)).toBe('ok')
    if (limits.kind !== 'ok') throw new Error('unreachable')
    expect(limits.value.newSessionIntervalSeconds).toBeGreaterThan(0)

    const marker = randomUUID()
    const created = committedEntry(await client.createSchedule({
      title: `x5 split schedule ${marker}`,
      prompt: `x5 split original prompt ${marker}`,
      timing: { kind: 'after', after_seconds: 3600 },
      target: { kind: 'new_once' },
    }), 'createSchedule')
    const scheduleId = created.id
    expect(created.status).toBe('active')
    expect(created.kind).toBe('after')
    expect(created.target.kind).toBe('new_once')

    const catalog = await client.scheduleCatalog()
    expect(catalog.kind, summarize(catalog)).toBe('ok')
    if (catalog.kind !== 'ok') throw new Error('unreachable')
    expect(catalog.value.some(entry => entry.id === scheduleId)).toBe(true)

    const list = await client.listSchedules({ active: true, limit: 10, offset: 0 })
    expect(list.kind, summarize(list)).toBe('ok')
    if (list.kind !== 'ok') throw new Error('unreachable')
    expect(list.value.total).toBeGreaterThanOrEqual(1)
    expect(list.value.shown).toBe(list.value.items.length)
    expect(list.value.items.some(entry => entry.id === scheduleId)).toBe(true)
    expect(list.value.limit).toBe(10)
    expect(list.value.offset).toBe(0)

    const viewed = await client.readSchedule(scheduleId)
    expect(viewed.kind, summarize(viewed)).toBe('ok')
    if (viewed.kind !== 'ok') throw new Error('unreachable')
    expect(viewed.value.id).toBe(scheduleId)
    expect(viewed.value.title).toBe(created.title)

    const edited = committedEntry(await client.editSchedule(scheduleId, {
      patch: {
        title: `x5 split schedule renamed ${marker}`,
        prompt: `x5 split edited prompt ${marker}`,
      },
      expectedUpdatedAt: revisionOf(viewed.value),
    }), 'editSchedule update')
    expect(edited.title).toBe(`x5 split schedule renamed ${marker}`)
    expect(edited.prompt).toBe(`x5 split edited prompt ${marker}`)
    expect(edited.updatedAt).not.toBe(viewed.value.updatedAt)

    const paused = committedEntry(await client.editSchedule(scheduleId, {
      patch: { active: false },
      expectedUpdatedAt: revisionOf(edited),
    }), 'editSchedule pause')
    expect(paused.status).toBe('paused')
    const resumed = committedEntry(await client.editSchedule(scheduleId, {
      patch: { active: true },
      expectedUpdatedAt: revisionOf(paused),
    }), 'editSchedule resume')
    expect(resumed.status).toBe('active')

    const conflict = await client.editSchedule(scheduleId, {
      patch: { title: `x5 split stale write ${marker}` },
      expectedUpdatedAt: revisionOf(created),
    })
    expect(rejectedCode(conflict, 'editSchedule stale expectedUpdatedAt')).toBe('schedule_conflict')
    const afterConflict = await client.readSchedule(scheduleId)
    expect(afterConflict.kind, summarize(afterConflict)).toBe('ok')
    if (afterConflict.kind !== 'ok') throw new Error('unreachable')
    expect(afterConflict.value.title).toBe(`x5 split schedule renamed ${marker}`)
    expect(afterConflict.value.updatedAt).toBe(resumed.updatedAt)

    const ran = await client.runSchedule(scheduleId)
    expect(ran.kind, summarize(ran)).toBe('accepted')
    if (ran.kind !== 'accepted') throw new Error('unreachable')
    const receipt = ran.value.lastDelivery
    expect(receipt, 'runSchedule returns the real delivery receipt').toBeDefined()
    if (receipt === undefined) throw new Error('unreachable')
    expect(receipt.messageId).not.toBe('')
    expect(ran.value.target.kind).toBe('session')
    expect(ran.value.prompt).toBe(`x5 split edited prompt ${marker}`)

    const history = await client.readScheduleHistory(scheduleId, { limit: 10 })
    expect(history.kind, summarize(history)).toBe('ok')
    if (history.kind !== 'ok') throw new Error('unreachable')
    expect(history.value.records.length).toBe(1)
    expect(history.value.records[0]?.messageId).toBe(receipt.messageId)
    expect(history.value.records[0]?.prompt).toBe(`x5 split edited prompt ${marker}`)
    expect(history.value.records[0]?.targetSessionId).toBe(receipt.targetSessionId)

    const badCursor = await client.readScheduleHistory(scheduleId, {
      limit: 1,
      before: `missing-cursor-${marker}`,
    })
    expect(rejectedCode(badCursor, 'readScheduleHistory invalid cursor')).toBe('delivery_cursor_not_found')

    const missing = await client.readSchedule(`missing-schedule-${marker}`)
    expect(rejectedCode(missing, 'readSchedule missing id')).toBe('schedule_not_found')

    await client.close()
    client = undefined
  } finally {
    try {
      await client?.close()
    } catch {
      // Primary failure keeps priority over an already-closed cleanup.
    }
    restoreEnv()
    await scene.dispose()
  }
})
