import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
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
  NativeSessionSummary,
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
  readonly entry: string
}> {
  installEnv(scene)
  const entry = join(scene.installation.profileDir, 'node_modules', '@xmoon76', 'dsh-pi-tui', 'dist', 'native-client.mjs')
  expect(existsSync(entry), `installed Native entry is absent: ${entry}`).toBe(true)
  const module = await import(pathToFileURL(entry).href) as {
    attachNativeClient: (options: NativeAttachOptions) => Promise<NativeClient>
  }
  return { attach: module.attachNativeClient, entry }
}

function summarize(result: { readonly kind: string; readonly code?: string }): string {
  return JSON.stringify({ kind: result.kind, ...(result.code === undefined ? {} : { code: result.code }) })
}

function okValue<T>(result: { readonly kind: string; readonly value?: T; readonly code?: string }, label: string): T {
  expect(result.kind, `${label}: ${summarize(result)}`).toBe('ok')
  assert(result.kind === 'ok', `${label}: ${summarize(result)}`)
  return result.value as T
}

function committedValue<T>(result: { readonly kind: string; readonly value?: T; readonly code?: string }, label: string): T {
  expect(result.kind, `${label}: ${summarize(result)}`).toBe('committed')
  assert(result.kind === 'committed', `${label}: ${summarize(result)}`)
  return result.value as T
}

function rejected(result: { readonly kind: string; readonly code?: string }, label: string): string {
  expect(result.kind, `${label}: ${summarize(result)}`).toBe('rejected')
  assert(result.kind === 'rejected', `${label}: ${summarize(result)}`)
  return result.code ?? ''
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

function rosterRow(rows: readonly NativeSessionSummary[], sessionId: string, label: string): NativeSessionSummary {
  const row = rows.find(candidate => candidate.sessionId === sessionId)
  expect(row, `${label}: Session roster row`).toBeDefined()
  assert(row !== undefined)
  return row
}

test('installed Native Client listFiles lists the Host workspace and chains readFile', { timeout: 900_000 }, async () => {
  const restoreEnv = preserveNativeEnvironment()
  const scene = await createSplitProcessScene()
  let client: NativeClient | undefined
  try {
    const { attach: attachNativeClient } = await loadInstalledNative(scene)
    const firstHost = await scene.startHost()
    installEnv(scene)
    client = await attach(scene, firstHost, attachNativeClient)

    const workspacePath = join(scene.workDir, `x7-files-workspace-${randomUUID()}`)
    mkdirSync(join(workspacePath, 'docs'), { recursive: true, mode: 0o700 })
    const report = `x7 installed listing report ${randomUUID()}\n`
    writeFileSync(join(workspacePath, 'docs', 'report.md'), report)
    writeFileSync(join(workspacePath, 'root.txt'), 'root bytes\n')
    const outsidePath = join(scene.workDir, `x7-files-outside-${randomUUID()}`)
    mkdirSync(outsidePath, { recursive: true, mode: 0o700 })
    writeFileSync(join(outsidePath, 'outside.txt'), 'outside\n')
    assert.notEqual(workspacePath, process.cwd(), 'the Host workspace must be distinct from the Client cwd')

    const workspace = committedValue(await client.createWorkspace(workspacePath), 'createWorkspace')
    const created = committedValue(await client.createSession({
      workspaceId: workspace.workspace.workspaceId,
      agentPreset: 'standard',
    }), 'createSession')
    const sessionId = created.sessionId

    // A Host restart persists the Session but drops its live Agent: this is
    // the cold Session the passive list read must leave inactive.
    await client.close()
    client = undefined
    await scene.stopHost(firstHost)
    const host = await scene.startHost()
    installEnv(scene)
    client = await attach(scene, host, attachNativeClient)

    const preAborted = new AbortController()
    preAborted.abort(new Error('x7 pre-aborted listing'))
    const notDispatched = await client.listFiles(sessionId, { path: workspacePath, signal: preAborted.signal })
    expect(notDispatched.kind, summarize(notDispatched)).toBe('not-dispatched')

    const coldBefore = okValue(await client.readSessionState(sessionId), 'cold state before listing')
    expect(coldBefore.active, 'the restarted Host Session has no live Agent').toBe(false)
    expect(rosterRow(okValue(await client.listSessions(), 'roster before listing'), sessionId,
      'roster before listing').agentAvailable).toBe(false)

    const root = okValue(await client.listFiles(sessionId, { path: workspacePath }), 'list root')
    expect(root.path).toBe('')
    expect(root.truncated).toBe(false)
    expect([...root.entries].sort((left, right) => left.name.localeCompare(right.name))).toEqual([
      { name: 'docs', type: 'directory' },
      { name: 'root.txt', type: 'file', size: 11 },
    ])

    const docs = okValue(await client.listFiles(sessionId, { path: join(workspacePath, 'docs') }), 'list docs')
    expect(docs.path).toBe('docs')
    expect(docs.truncated).toBe(false)
    expect(docs.entries).toEqual([
      { name: 'report.md', type: 'file', size: Buffer.byteLength(report) },
    ])
    const child = docs.entries[0]
    assert(child !== undefined)
    const filePath = docs.path === '' ? child.name : `${docs.path}/${child.name}`
    const bytes = okValue(await client.readFile(sessionId, {
      path: join(workspacePath, filePath),
    }), 'readFile chained from listFiles')
    expect(new TextDecoder().decode(bytes.data)).toBe(report)
    expect(bytes.bytes).toBe(Buffer.byteLength(report))
    expect(bytes.offset).toBe(0)
    expect(bytes.eof).toBe(true)
    expect(typeof bytes.version).toBe('string')
    expect(bytes.version.length).toBeGreaterThan(0)

    expect(rejected(await client.listFiles(sessionId, {
      path: outsidePath,
    }), 'outside workspace')).toBe('workspace-file/outside-workspace')
    expect(rejected(await client.listFiles(sessionId, { path: join(workspacePath, 'docs', 'report.md') }), 'non-directory'))
      .toBe('workspace-file/not-directory')
    expect(rejected(await client.listFiles(sessionId, { path: join(workspacePath, 'docs', 'missing.md') }), 'missing path'))
      .toBe('workspace-file/not-found')
    expect(rejected(await client.listFiles(sessionId, { path: '.' }), 'relative list'))
      .toBe('gateway/bad-request')
    expect(rejected(await client.listFiles(sessionId, { path: workspacePath, hostId: 'x7-files-unknown-host' }), 'unknown host'))
      .toBe('workspace-file/host-not-authorized')
    expect(rejected(await client.readFile(sessionId, {
      path: join(workspacePath, 'root.txt'),
      hostId: 'x7-files-unknown-host',
    }), 'unknown host read')).toBe('workspace-file/host-not-authorized')
    const outsideBytes = okValue(await client.readFile(sessionId, { path: join(outsidePath, 'outside.txt') }), 'outside single-file read')
    expect(new TextDecoder().decode(outsideBytes.data)).toBe('outside\n')
    const missingSession = await client.listFiles(`x7-files-missing-${randomUUID()}`, { path: workspacePath })
    expect(rejected(missingSession, 'missing Session')).toMatch(/^(?:gateway\/lookup-|workspace-file\/)/u)

    const coldAfter = okValue(await client.readSessionState(sessionId), 'cold state after listing')
    expect(coldAfter.active, 'listing must not activate the cold Session').toBe(false)
    expect(rosterRow(okValue(await client.listSessions(), 'roster after listing'), sessionId,
      'roster after listing').agentAvailable).toBe(false)

    await client.close()
    const closed = await client.listFiles(sessionId, { path: workspacePath })
    expect(closed.kind, summarize(closed)).toBe('closed')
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
