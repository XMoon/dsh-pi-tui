/**
 * The real Host → generated Remote wire for the file
 * preview (`test/integration`).
 *
 * One in-process Remote carrier, the OFFICIAL `@deepseek-ai/dsh-api-workspace-files`
 * Host service the bundle's `cordis.patch.yml` mounts, and the generated Client
 * namespace contribution `src/app/remote/client-runtime.ts` mounts. The point is
 * the ROUTING, not a fake interface:
 *
 * ```text
 * Client remote.workspaceFiles.stat/read -> Host WorkspaceFiles (Session-derived scope)
 *                                        -> composed Host filesystem (real file bytes)
 * ```
 *
 * Reproduces the official workspaceFiles service, Session scope lookup,
 * generated Client namespace and in-process Gateway. The model and other
 * readiness stand-ins in remote-application-fixture are not on this read path.
 * No OS process transport, physical terminal or browser is exercised.
 * @module @xmoon76/dsh-pi-tui/integration/delivered-file-preview-wire.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { DeliveredFileReadError } from '../../src/runtime/deliverables-port.ts'
import { DeliveredFilesPanel } from '../../src/tui/deliverables/delivered-files-panel.ts'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import { RemoteDeliveredFileReadPort } from '../../src/runtime/remote/deliverables-remote.ts'
import { createRemoteApplicationHostFixture, waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const abort = new AbortController().signal

async function assertRejectsCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DeliveredFileReadError, `expected a definite refusal, got ${String(error)}`)
    assert.equal(error.code, code)
    return true
  })
}

test('the generated workspaceFiles Remote and Direct serve the same Host file and preview', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'pr2-wire-preset')
  const workspace = life.tempDir('dsh-pr2-wire-ws-')
  const docsDir = join(workspace, 'docs')
  mkdirSync(docsDir, { recursive: true })
  const filePath = join(docsDir, 'report.md')
  const content = 'line one\nline two\nline three\n'
  writeFileSync(filePath, content)
  const sessionId = SessionId('pr2-wire-session')
  await host.harness.create(sessionId, undefined, { cwd: workspace })

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())

  // The generated namespace is exercised through the production semantic port.
  const port = new RemoteDeliveredFileReadPort(client.remote.workspaceFiles, client.connection.generation)
  const declared = filePath
  const stat = await port.stat(sessionId, declared, abort)
  assert.equal(typeof stat.version, 'string')
  assert.equal(stat.bytes, Buffer.byteLength(content))
  const viaPort = await port.read(sessionId, declared, 1, abort)
  assert.deepEqual(viaPort, {
    stat, offset: 1, limit: 120, lines: 3, eof: true,
    text: 'line one\nline two\nline three',
  })
  const past = await port.read(sessionId, declared, 4, abort)
  assert.deepEqual(past, { stat, offset: 4, limit: 120, lines: 0, eof: true, text: '' })
  // A historical relative declaration is refused by the official Host path
  // grammar, never resolved against the Client cwd.
  await assert.rejects(port.stat(sessionId, 'docs/report.md', abort), (error: unknown) => {
    assert.equal((error as { readonly code?: unknown }).code, 'gateway/bad-request')
    return true
  })

  const missingPath = join(workspace, 'missing.md')
  await assertRejectsCode(port.stat(sessionId, missingPath, abort), 'not-found')
  const binaryPath = join(workspace, 'binary.bin')
  writeFileSync(binaryPath, Buffer.from([0x61, 0x00, 0x62]))
  await assertRejectsCode(port.read(sessionId, binaryPath, 1, abort), 'not-text')
  await assertRejectsCode(port.stat('missing-session', filePath, abort), 'session-unavailable')

  // ── The REAL chain all the way to the PAINTED page ─────────────────────
  // Host file bytes -> official workspaceFiles over the generated Remote wire
  // -> RemoteDeliveredFileReadPort -> the panel's preview state machine ->
  // the rows the Details page paints. Nothing in this leg is a stand-in: the
  // snapshot names the declared path, and the capability is the port above.
  const bound = {
    stat: (path: string, signal: AbortSignal) => port.stat(sessionId, path, signal),
    read: (path: string, offset: number, signal: AbortSignal) =>
      port.read(sessionId, path, offset, signal),
  }
  // A UNIQUE token in the real file: no stub, constant or replayed body can
  // satisfy this assertion — only the bytes on the Host filesystem can.
  const token = randomUUID()
  const panelPath = join(workspace, 'docs', 'panel-real.md')
  writeFileSync(panelPath, `the real report\n${token}\ntail line\n`)
  const panel = new DeliveredFilesPanel({
    snapshot: {
      subjectKind: 'main',
      sessionId,
      sourceIdentity: {},
      turns: [{ turn: 1, files: [{ path: panelPath, description: 'the real report' }] }],
    },
    initial: { turn: 1, path: panelPath, page: 'details' },
    preview: bound,
    requestRender: () => {},
    close: () => {},
    copyPath: (_path, settle) => settle(true),
  })
  life.defer(() => panel.dispose())
  panel.setMaxRows(20)
  const paintRows = (): string[] => panel.render(96).map(row => stripTerminalSequences(row))
  const paint = (): string => paintRows().join('\n')
  // Wait for the REAL wire to settle instead of assuming a tick count.
  await waitFor('the Host preview body', () => paint().includes(token), 5_000)
  const rows = paintRows()
  const painted = rows.join('\n')
  assert.ok(painted.includes(token), `the UNIQUE Host bytes reach the painted page:\n${painted}`)
  assert.ok(painted.includes('the real report'), `the first real line is painted:\n${painted}`)
  assert.ok(painted.includes('tail line'), `the tail line is painted:\n${painted}`)
  assert.ok(painted.includes(panelPath.split('/').at(-1)!), 'the declared path basename remains the displayed identity')
  assert.ok(!painted.includes('Loading'), `the page left the loading state:\n${painted}`)

  // The SAME chain on a REAL refusal: the Host's official not-found code maps
  // to the definite sentence the user reads.
  const missingPanel = new DeliveredFilesPanel({
    snapshot: {
      subjectKind: 'main',
      sessionId,
      sourceIdentity: {},
      turns: [{ turn: 1, files: [{ path: join(workspace, 'missing.md') }] }],
    },
    initial: { turn: 1, path: join(workspace, 'missing.md'), page: 'details' },
    preview: bound,
    requestRender: () => {},
    close: () => {},
    copyPath: (_path, settle) => settle(true),
  })
  life.defer(() => missingPanel.dispose())
  missingPanel.setMaxRows(20)
  const missingPaint = (): string =>
    missingPanel.render(96).map(row => stripTerminalSequences(row)).join('\n')
  await waitFor('the official missing-file refusal', () => missingPaint().includes('File no longer exists'), 5_000)
  assert.ok(missingPaint().includes('File no longer exists on Host'),
    `a real official refusal paints its definite sentence:\n${missingPaint()}`)
})

test('126 delivered files: only the SELECTED file reaches the Host, counted at the real service', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'pr2-bulk-preset')
  const workspace = life.tempDir('dsh-pr2-bulk-ws-')
  mkdirSync(workspace, { recursive: true })
  const sessionId = SessionId('pr2-bulk-session')
  await host.harness.create(sessionId, undefined, { cwd: workspace })

  // 126 REAL files, each with a unique body.
  const paths: string[] = []
  for (let index = 0; index < 126; index += 1) {
    const path = join(workspace, `f-${String(index + 1).padStart(3, '0')}.md`)
    writeFileSync(path, `body of file ${index + 1}\n`)
    paths.push(path)
  }

  // Count AT THE ACTUAL Host service: patch the mounted official instance's own
  // methods (unbound originals, restored in `finally`), so the count is what the
  // Host really served — never a stub's tally.
  const service = host.ctx.get('workspaceFiles') as unknown as {
    stat(...args: unknown[]): Promise<unknown>
    read(...args: unknown[]): Promise<unknown>
  }
  const originalStat = service.stat
  const originalRead = service.read
  const served: string[] = []
  service.stat = function patchedStat(this: unknown, ...args: unknown[]) {
    served.push(`stat:${String((args[1] as { readonly path?: unknown } | undefined)?.path)}`)
    return originalStat.apply(this, args)
  }
  service.read = function patchedRead(this: unknown, ...args: unknown[]) {
    served.push(`read:${String((args[1] as { readonly path?: unknown } | undefined)?.path)}`)
    return originalRead.apply(this, args)
  }
  try {
    const hostRuntime = await createRemoteHostRuntime(host.ctx)
    life.defer(() => hostRuntime.dispose())
    const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
    life.defer(() => client.dispose())
    const port = new RemoteDeliveredFileReadPort(client.remote.workspaceFiles, client.connection.generation)
    const bound = {
      stat: (path: string, signal: AbortSignal) => port.stat(sessionId, path, signal),
      read: (path: string, offset: number, signal: AbortSignal) => port.read(sessionId, path, offset, signal),
    }
    const panel = new DeliveredFilesPanel({
      snapshot: {
        subjectKind: 'main',
        sessionId,
        sourceIdentity: {},
        turns: [{ turn: 1, files: paths.map(path => ({ path })) }],
      },
      initial: { turn: 1, path: paths[0], page: 'details' },
      preview: bound,
      requestRender: () => {},
      close: () => {},
      copyPath: (_path, settle) => settle(true),
    })
    life.defer(() => panel.dispose())
    panel.setMaxRows(20)
    const paint = (): string => panel.render(96).map(row => stripTerminalSequences(row)).join('\n')
    await waitFor('the selected Host file body', () => paint().includes('body of file 1'), 5_000)
    assert.ok(paint().includes('body of file 1'), paint())

    // F08: entering ONE preview is one stat + one read, for THAT path only.
    assert.deepEqual(served, [`stat:${paths[0]}`, `read:${paths[0]}`],
      `126 declared files must not fan out into 126 Host requests: ${JSON.stringify(served)}`)

    // Selecting another row on the Files page still reads nothing.
    served.length = 0
    panel.handleInput('\u001b') // Esc back to Files
    for (let step = 0; step < 5; step += 1) panel.handleInput('\u001b[B') // ↓
    panel.render(96)
    assert.deepEqual(served, [], `browsing the list issues no Host request: ${JSON.stringify(served)}`)
  } finally {
    service.stat = originalStat
    service.read = originalRead
  }
})
