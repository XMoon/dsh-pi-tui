/**
 * Web workspace locality: the Host owns the registered Workspace, the Split
 * TUI Client and the Browser keep their own local files, and the official
 * workspace-changes chain is read from the same Host Session.
 *
 * The Session is created by the Browser in a Workspace adopted through the
 * official generated `workspace.create` Remote. The Host Session header must
 * name that canonical Workspace BEFORE the TUI resumes it; a path-shaped
 * directory, the documents default or a name is never accepted as a substitute.
 *
 * Evidence level: real packed Host + real TUI + real Chromium, the real Host
 * `write` tool, the official Browser upload/terminal controls and the
 * authenticated workspace-changes summary/diff routes.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  closeWebPage,
  enableWeb,
  leaveToComposer,
  waitForFrame,
} from '../../../support/split-process-web-ui.ts'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

/** A valid 1x1 PNG carrying a run-unique tEXt chunk, so storage bytes can
 *  never match a fixed constant left by another Scene. */
function pngWithNonce(nonce: string): Buffer {
  const text = Buffer.from(`Comment\0${nonce}`, 'latin1')
  const chunk = Buffer.alloc(12 + text.length)
  chunk.writeUInt32BE(text.length, 0)
  chunk.write('tEXt', 4, 'latin1')
  text.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + text.length)), 8 + text.length)
  const iend = PNG.indexOf(Buffer.from('IEND', 'latin1'))
  return Buffer.concat([PNG.subarray(0, iend - 4), chunk, PNG.subarray(iend - 4)])
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

async function waitForC1(
  root: string,
  kind: string,
  label: string,
  predicate: (event: Record<string, any>) => boolean = () => true,
  timeoutMs = 180_000,
): Promise<Record<string, any>> {
  const path = join(root, 'events.jsonl')
  const started = Date.now()
  for (;;) {
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8')
      for (const line of text.split('\n')) {
        if (line === '') continue
        let event: Record<string, any>
        try {
          event = JSON.parse(line)
        } catch {
          continue
        }
        if (event.kind === kind && predicate(event)) return event
      }
    }
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the Host fixture never recorded ${kind}`)
    await sleep(50)
  }
}

function hostStorageMatches(dshHome: string, needle: string | Buffer): string | undefined {
  const roots = ['attachments', 'storages', 'files']
    .map(name => join(dshHome, name))
    .filter(root => existsSync(root))
  for (const root of roots) {
    const stack = [root]
    while (stack.length > 0) {
      const current = stack.pop() as string
      let stats
      try {
        stats = statSync(current)
      } catch (error) {
        // The live Host atomically writes and renames projection-cache temp
        // entries while this scan runs; a vanished transient is not a match.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (stats.isDirectory()) {
        let names: string[]
        try {
          names = readdirSync(current)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        for (const name of names) stack.push(join(current, name))
        continue
      }
      if (stats.size > 8 * 1024 * 1024) continue
      let contents: Buffer
      try {
        contents = readFileSync(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (contents.includes(needle)) return current
    }
  }
  return undefined
}

async function resumeTuiSession(client: SplitProcessClient, sessionId: string, label: string): Promise<void> {
  await leaveToComposer(client, `${label} composer`)
  await client.type(`/resume ${sessionId}`)
  await client.press('Enter')
  await client.waitForSurfaceStatus(
    candidate => candidate.sessionOpen === true && candidate.openSessionId === sessionId,
    `${label} resumed Session`, 120_000)
}

async function closeTui(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await leaveToComposer(client, `${label} exit`)
  await client.type('/exit')
  await client.press('Enter')
  const deadline = Date.now() + 60_000
  let choice = false
  for (;;) {
    const state = await client.state().catch(() => undefined)
    if (state?.exited === true) break
    if (!choice) {
      const frame = await client.text().catch(() => '')
      if (frame.includes('Disconnect from dsh-pi-tui')) {
        await client.press('Enter').catch(() => undefined)
        choice = true
      }
    }
    if (Date.now() >= deadline) throw new Error(`${label}: the TUI did not exit`)
    await sleep(100)
  }
  expect(await client.close(), `${label} normal exit`).toEqual({ code: 0, signal: null })
}

function gitIn(cwd: string, args: string[]): { status: number | null; stderr: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { status: result.status, stderr: result.stderr ?? '' }
}

test('web workspace locality uses the registered host workspace without confusing local files', async () => {
  const scene = await createSplitProcessScene({ browser: true })
  let host: SplitProcessHostHandle | undefined
  let client: SplitProcessClient | undefined
  let clientCwd = ''
  const nonce = `web-locality-${String(Date.now())}`
  try {
    host = await scene.startHost({ scenario: 'web-workspace-changes', webUi: true })
    const workRoot = host.workloadRoot as string
    expect(workRoot, 'the workspace Host has no workload root').toBeTruthy()
    const changesNonce = host.webChangesNonce
    if (typeof changesNonce !== 'string' || changesNonce === '') {
      throw new Error('the workspace Host published no workload nonce')
    }
    const dirs = clientDirectories(scene, 'locality-tui')
    clientCwd = dirs.cwd
    const hostWorkspacePath = join(scene.workDir, 'host-workspace')
    const otherWorkspacePath = join(scene.workDir, 'other-workspace')
    mkdirSync(hostWorkspacePath, { recursive: true, mode: 0o700 })
    mkdirSync(otherWorkspacePath, { recursive: true, mode: 0o700 })
    const hostWorkspace = realpathSync(hostWorkspacePath)
    const otherWorkspace = realpathSync(otherWorkspacePath)
    client = await scene.startClient({ label: 'locality-tui', ...dirs })
    await enableWeb(client, 'locality enable')
    await closeWebPage(client, 'locality enable')

    // The Host owns the Workspace adoption through the official generated
    // Remote; the Browser then has to SEE the same Workspace rows.
    const adopted = await scene.workspaceCreate(hostWorkspace)
    expect(adopted.ok, 'the Host did not adopt the dedicated Workspace').toBe(true)
    expect(adopted.created, 'the dedicated Workspace was not created').toBe(true)
    expect(adopted.workspaceId, 'the Host returned no Workspace id').toBeTruthy()
    const adoptedOther = await scene.workspaceCreate(otherWorkspace)
    expect(adoptedOther.ok, 'the Host did not adopt the second Workspace').toBe(true)
    expect(adoptedOther.workspaceId, 'the Host returned no second Workspace id').toBeTruthy()
    expect(adoptedOther.workspaceId).not.toBe(adopted.workspaceId)

    const login = await scene.webAction(host, { kind: 'login' })
    expect(login.shellReady, 'the Browser shell never became ready').toBe(true)

    let hostLabel: string | undefined
    let otherLabel: string | undefined
    let hostRowKey: string | undefined
    const workspaceDeadline = Date.now() + 120_000
    while ((hostLabel === undefined || otherLabel === undefined) && Date.now() < workspaceDeadline) {
      const listed = await scene.webAction(host, { kind: 'workspaces' })
      const rows = (listed.workspaces as Array<Record<string, any>>)
      const hostRow = rows.find(entry => entry.key === `workspace:${adopted.workspaceId}`)
      const otherRow = rows.find(entry => entry.key === `workspace:${adoptedOther.workspaceId}`)
      hostLabel = hostRow === undefined ? undefined : String(hostRow.label)
      hostRowKey = hostRow === undefined ? undefined : String(hostRow.key)
      otherLabel = otherRow === undefined ? undefined : String(otherRow.label)
      if (hostLabel === undefined || otherLabel === undefined) await sleep(500)
    }
    expect(hostLabel, 'the Browser never observed the adopted host Workspace').toBeTruthy()
    expect(otherLabel, 'the Browser never observed the second Workspace').toBeTruthy()
    // The row key is the Host-issued Workspace id, not merely a similar label.
    expect(hostRowKey, 'the Browser Workspace row is not bound to the official workspaceId')
      .toBe(`workspace:${adopted.workspaceId}`)

    const created = await scene.webAction(host, { kind: 'new-session', workspaceId: String(adopted.workspaceId) })
    const sessionId = created.sessionId as string
    expect(sessionId, 'the Browser did not create the Workspace Session').toBeTruthy()
    const header = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'session', 'the Workspace Session header', 120_000) as unknown as Record<string, any>
    expect(typeof header.cwd, 'the Session header records no absolute cwd').toBe('string')
    expect(realpathSync(String(header.cwd)), 'the Session cwd is not the registered host Workspace')
      .toBe(realpathSync(hostWorkspace))
    expect(realpathSync(String(header.cwd)), 'the Session cwd is the TUI Client cwd')
      .not.toBe(realpathSync(clientCwd))

    // The official workspace-changes provider needs the real Git baseline of
    // the registered Workspace, exactly like the legacy WP-11 fixture.
    expect(gitIn(hostWorkspace, ['init', '--quiet']).status, 'git init in the host Workspace').toBe(0)
    writeFileSync(join(hostWorkspace, 'README.md'), `w5-base-${nonce}\n`, { mode: 0o600 })
    expect(gitIn(hostWorkspace, ['add', '--all']).status, 'git add in the host Workspace').toBe(0)
    expect(gitIn(hostWorkspace,
      ['-c', 'user.name=Web Fixture', '-c', 'user.email=web-fixture@example.invalid', 'commit', '--quiet', '-m', 'w5 baseline']).status,
    'git commit in the host Workspace').toBe(0)

    await resumeTuiSession(client, sessionId, 'locality')
    await waitForFrame(client, frame => frame.includes('❯'), 'the T7 composer', 60_000)
    await sleep(800)
    await client.type(`w5-changes-${changesNonce}`)
    await client.press('Enter')
    await waitForC1(workRoot, 'web-changes-write-issued', 'the Host change write',
      event => event.sessionId === sessionId)
    await waitForFrame(client, frame => frame.includes('changed.txt'), 'the TUI changed-file link', 180_000)
    const changed = join(hostWorkspace, 'changed.txt')
    expect(existsSync(changed), 'the Host write did not land in the registered Workspace').toBe(true)
    expect(readFileSync(changed, 'utf8'), 'the Host change exact bytes').toBe(`w5-change-${changesNonce}\n`)
    expect(existsSync(join(clientCwd, 'changed.txt')), 'the Host write landed in the TUI cwd').toBe(false)
    expect(existsSync(join(otherWorkspace, 'changed.txt')), 'the Host write landed in the other Workspace').toBe(false)

    const changes = await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'workspace/changes', 'the official workspace/changes event', 120_000)
    const changedFiles = await scene.webAction(host, { kind: 'changed-files', sessionId })
    expect(changedFiles.cardVisible, 'the Browser never painted the official Changed Files card').toBe(true)
    expect(changedFiles.cardPaths, 'the Changed Files card itself did not list changed.txt')
      .toEqual(['changed.txt'])
    expect(changedFiles.paths, 'the Browser changed-files region did not list changed.txt')
      .toEqual(expect.arrayContaining(['changed.txt']))
    const changedDiff = await scene.webAction(host,
      { kind: 'changed-diff', sessionId, seq: Number(changes.seq) })
    expect(changedDiff.summaryStatus, 'the authenticated changes.summary route').toBe(200)
    expect(changedDiff.summary.total, 'the summary total').toBe(1)
    expect(changedDiff.summary.files[0].path, 'the summary path').toBe('changed.txt')
    expect(changedDiff.summary.files[0].added, 'the summary added lines').toBeGreaterThanOrEqual(1)
    expect(changedDiff.diffStatus, 'the authenticated changes.diff route').toBe(200)
    expect(changedDiff.diff.kind, 'the comparison kind').toBe('text')
    expect(changedDiff.diff.before, 'the comparison before fact').toBe(false)
    expect(changedDiff.diff.after, 'the comparison after fact').toBe(true)
    const added = changedDiff.diff.hunks.flatMap((hunk: Record<string, any>) => hunk.lines)
      .filter((line: string) => line.startsWith('+')).join('\n')
    expect(added, 'the official comparison does not serve the recorded line').toContain(`w5-change-${changesNonce}`)

    // ── Browser-local upload -> Host storage -> both surfaces ────────────
    const uploaded = await scene.webAction(host,
      { kind: 'upload', file: 'browser-local-sentinel.txt', marker: nonce })
    expect(uploaded.painted, 'the Browser upload was not painted in the composer').toBe(true)
    await scene.webAction(host, { kind: 'send-prompt', text: `w5-browser-upload-${nonce}` })
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'user/message'
      && JSON.stringify(event).includes('browser-local-sentinel.txt')
      && JSON.stringify(event).includes(`w5-browser-upload-${nonce}`),
    'the Browser upload durable user message', 120_000)
    expect(hostStorageMatches(scene.installation.dshHome, `browser-local-${nonce}`),
      'the Browser-local uploaded bytes never reached Host storage').toBeTruthy()
    await waitForFrame(client, frame => frame.includes('browser-local-sentinel.txt'),
      'the TUI Browser-attachment view', 120_000)

    // ── TUI Client-local image intake -> Host attachment bytes ───────────
    const imagePath = join(clientCwd, 'tui-local-image.png')
    const image = pngWithNonce(`tui-image-${nonce}`)
    writeFileSync(imagePath, image, { mode: 0o600 })
    const privatePath = join(clientCwd, 'tui-private-sentinel.txt')
    writeFileSync(privatePath, `tui-private-${nonce}\n`, { mode: 0o600 })
    await client.type(`/image ${imagePath}`)
    await client.press('Enter')
    await waitForFrame(client, frame => frame.includes('[image #'), 'the TUI staged image', 60_000)
    await client.type(`w5-tui-image-${nonce}`)
    await client.press('Enter')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'user/message'
      && JSON.stringify(event).includes(`w5-tui-image-${nonce}`)
      && JSON.stringify(event).includes('"type":"image"'),
    'the TUI Client-local image message', 120_000)
    expect(hostStorageMatches(scene.installation.dshHome, image),
      'the TUI Client-local image bytes never reached Host storage').toBeTruthy()
    expect(hostStorageMatches(scene.installation.dshHome, `tui-private-${nonce}`),
      'the Host read a TUI-private file that was never attached').toBeUndefined()

    // ── Host Web shell runs in the REGISTERED Host workspace ─────────────
    const shellMarker = `t7-shell-${nonce}`
    await scene.webAction(host, { kind: 'workspace-shell', marker: shellMarker })
    const shellPath = join(hostWorkspace, 'host-shell-pwd.txt')
    const markerPath = join(hostWorkspace, 'host-shell-marker.txt')
    const shellDeadline = Date.now() + 120_000
    while (!(existsSync(shellPath) && existsSync(markerPath))) {
      if (Date.now() >= shellDeadline) throw new Error('the Host Web shell never wrote its Workspace markers')
      await sleep(100)
    }
    expect(readFileSync(markerPath, 'utf8').trim(), 'the Host Web shell marker content').toBe(shellMarker)
    expect(realpathSync(readFileSync(shellPath, 'utf8').trim()), 'the Host Web shell cwd')
      .toBe(realpathSync(hostWorkspace))
    expect(existsSync(join(clientCwd, 'host-shell-marker.txt')), 'the Host shell marker landed in the TUI cwd').toBe(false)
    expect(existsSync(join(otherWorkspace, 'host-shell-marker.txt')), 'the Host shell marker landed in the other Workspace').toBe(false)

    // ── Client-local export through the official `/transcript` Save seat ──
    // The Browser route read is the independent expected bytes; the TUI Save
    // gesture owns the write, and the Client directory is run-owned.
    const stableDeadline = Date.now() + 120_000
    for (;;) {
      const events = scene.sessionEvents(sessionId) ?? []
      const starts = events.filter(event => event.type === 'turn/start').length
      const ends = events.filter(event => event.type === 'turn/end').length
      if (starts > 0 && starts === ends) break
      if (Date.now() >= stableDeadline) throw new Error('the Session still has an in-flight Turn before export')
      await sleep(200)
    }
    const official = await scene.webAction(host, { kind: 'session-markdown', sessionId, marker: nonce })
    expect(official.status, 'the official session markdown route').toBe(200)
    expect(String(official.contentType), 'the official session markdown content type').toContain('text/markdown')
    expect(official.markerPresent, 'the official markdown lacks the run marker').toBe(true)
    const transcriptDir = join(clientCwd, 'transcript-output')
    mkdirSync(transcriptDir, { recursive: true, mode: 0o700 })
    expect(readdirSync(transcriptDir), 'the transcript output directory was not empty').toEqual([])
    await client.type('/transcript')
    await client.press('Enter')
    await waitForFrame(client, frame => frame.includes('Save readable transcript'),
      'the transcript Save seat', 120_000)
    await client.type('\x15')
    await client.type(transcriptDir)
    await waitForFrame(client, frame => frame.includes('Save [Enter]'),
      'the settled transcript directory action', 120_000)
    await client.press('Enter')
    const transcriptDeadline = Date.now() + 120_000
    for (;;) {
      if (readdirSync(transcriptDir).some(name => name.endsWith('.md'))) break
      if (Date.now() >= transcriptDeadline) throw new Error('the TUI transcript Save wrote no markdown file')
      await sleep(200)
    }
    const transcriptFiles = readdirSync(transcriptDir)
    expect(transcriptFiles.length, 'the transcript Save wrote more than one artifact').toBe(1)
    const target = join(transcriptDir, transcriptFiles[0])
    expect(target.endsWith('.md'), 'the transcript artifact is not markdown').toBe(true)
    const bytes = readFileSync(target)
    expect(bytes.byteLength, 'the transcript bytes differ from the official markdown').toBe(official.bytes)
    expect(createHash('sha256').update(bytes).digest('hex'),
      'the transcript digest differs from the official markdown').toBe(official.sha256)
    expect(bytes.includes(nonce), 'the transcript lacks the unique run marker').toBe(true)
    expect(existsSync(join(hostWorkspace, transcriptFiles[0])),
      'the transcript artifact was written into the Host Workspace').toBe(false)
    expect(existsSync(join(otherWorkspace, transcriptFiles[0])),
      'the transcript artifact was written into the other Workspace').toBe(false)
    await client.waitForSurfaceStatus(status => status.sessionOpen === true && status.openSessionId === sessionId,
      'the TUI stayed on the exported Session', 60_000)

    await closeTui(client, 'locality TUI')
    client = undefined
    await scene.stopHost(host)
    host = undefined
  } finally {
    if (client !== undefined && !client.closed) {
      await closeTui(client, 'locality cleanup').catch(async () => { await client?.close().catch(() => undefined) })
    }
    if (host !== undefined && !host.exited) await scene.stopHost(host).catch(() => undefined)
    await scene.dispose()
  }
})
