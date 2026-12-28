/**
 * Installed-package Split-process proof for Native Client Host Schedule.
 *
 * REAL: the packed `@xmoon76/dsh-pi-tui/native-client` entry, a real Host/Client
 * over local/3, the official generated `schedule` namespace, Host storage, a
 * real delivery receipt and a created Session. ABSENT: a physical terminal.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from 'vitest'
import {
  createSplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  createInstalledAttacher,
  preserveNativeEnvironment,
} from '../../../support/native-remote-fixture.ts'
import type {
  NativeClient,
  NativeRemoteClient,
  NativeScheduleCatalogEntry,
} from '../../../../src/app/remote-process/native-client.ts'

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

test.each(['local', 'remote'] as const)('installed Native Client manages Host schedules through the real split wire (%s)', { timeout: 900_000 }, async (mode) => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  const attacher = await createInstalledAttacher(scene, mode, { label: 'schedule' })
  let client: NativeClient | NativeRemoteClient | undefined
  try {
    const host = await scene.startHost()
    await attacher.login(host)
    client = await attacher.attach(host)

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

    // A real Host-path workspace destination receives the delivered Session
    // and membership; the Host owns the cross-field validation.
    const workspacePath = join(scene.workDir, `x5-schedule-workspace-${marker}`)
    mkdirSync(workspacePath, { recursive: true, mode: 0o700 })
    const workspace = await client.createWorkspace(workspacePath)
    expect(workspace.kind, summarize(workspace)).toBe('committed')
    if (workspace.kind !== 'committed') throw new Error('unreachable')
    const workspaceId = workspace.value.workspace.workspaceId
    const workspaceSchedule = committedEntry(await client.createSchedule({
      title: `x5 workspace schedule ${marker}`,
      prompt: `x5 workspace prompt ${marker}`,
      timing: { kind: 'after', after_seconds: 3600 },
      target: { kind: 'new_once', create: { workspaceId, agentPreset: 'standard' } },
    }), 'createSchedule workspace destination')
    expect(workspaceSchedule.target.kind).toBe('new_once')
    if (workspaceSchedule.target.kind === 'new_once') {
      expect(workspaceSchedule.target.create.workspaceId).toBe(workspaceId)
    }
    const ranWorkspace = await client.runSchedule(workspaceSchedule.id)
    expect(ranWorkspace.kind, summarize(ranWorkspace)).toBe('accepted')
    if (ranWorkspace.kind !== 'accepted') throw new Error('unreachable')
    const workspaceReceipt = ranWorkspace.value.lastDelivery
    assert.ok(workspaceReceipt !== undefined, 'workspace schedule returned no delivery receipt')
    const deliveredSessionId = workspaceReceipt.targetSessionId
    expect(deliveredSessionId).not.toBe('')
    const deliveredInfo = await (async () => {
      const deadline = Date.now() + 60_000
      for (;;) {
        const info = await client!.readSessionInfo(deliveredSessionId)
        if (info.kind === 'ok') return info.value
        if (Date.now() >= deadline) throw new Error(`delivered Session info did not appear: ${summarize(info)}`)
        await sleep(50)
      }
    })()
    expect(deliveredInfo.cwd).toBe(workspacePath)
    const roster = await client.listWorkspaces()
    expect(roster.kind, summarize(roster)).toBe('ok')
    if (roster.kind === 'ok') {
      const row = roster.value.items.find(item => item.workspaceId === workspaceId)
      expect(row, 'the delivered Session membership names its workspace').toBeDefined()
      expect(row?.sessionIds).toContain(deliveredSessionId)
    }
    const both = await client.createSchedule({
      title: `x5 invalid target ${marker}`,
      prompt: `x5 invalid prompt ${marker}`,
      timing: { kind: 'after', after_seconds: 3600 },
      target: { kind: 'new_once', create: { workspaceId, cwd: workspacePath } },
    })
    expect(both.kind, summarize(both)).toBe('rejected')
    const catalogAfterBoth = await client.scheduleCatalog()
    expect(catalogAfterBoth.kind).toBe('ok')
    if (catalogAfterBoth.kind === 'ok') {
      expect(catalogAfterBoth.value.some(entry => entry.title === `x5 invalid target ${marker}`)).toBe(false)
    }

    await client.close()
    client = undefined
  } finally {
    try {
      await client?.close()
    } catch {
      // Primary failure keeps priority over an already-closed cleanup.
    }
    await attacher.close().catch(() => undefined)
    restoreEnv()
    await scene.dispose()
  }
})
