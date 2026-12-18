/**
 * Split-process business anchor: Host user-shell execution and OS sandbox
 * policy enforcement over the packed PTY Host/Client path.
 *
 * Runs one Scene with two sequential Host generations (`shell-execution`
 * bypass -> `shell-sandbox` sandbox) to qualify Host locality, raw Bash
 * semantics, `!` vs `!!`, live multiline Tab completion via bracketed paste,
 * bounded large-stream truncation, and positive/negative sandbox confinement
 * against the same non-temp outside target.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

type WorkEvent = Record<string, any>

const { waitForC1WorkEvent } = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function splitFrame(frame: string): { composer: string; below: string } {
  const lines = frame.split('\n')
  const ruleIndices: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (/^─{10,}$/u.test(lines[index]!.trim())) ruleIndices.push(index)
  }
  if (ruleIndices.length < 2) return { composer: '', below: '' }
  const top = ruleIndices.at(-2)!
  const bottom = ruleIndices.at(-1)!
  return {
    composer: lines.slice(top + 1, bottom).join('\n'),
    below: lines.slice(bottom + 1).join('\n'),
  }
}

function composerRows(frame: string): string[] {
  return splitFrame(frame).composer
    .split('\n')
    .map(line => line.replace(/[│┌┐└┘─]/gu, ' ').trim())
    .filter(Boolean)
}

async function waitForFrame(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const started = Date.now()
  for (;;) {
    const frame = await client.text()
    if (predicate(frame)) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms; frame=${JSON.stringify(frame.slice(-2000))}`)
    }
    await sleep(50)
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: condition not met within ${String(timeoutMs)}ms`)
    }
    await sleep(50)
  }
}

async function waitForEmptyMode(
  client: SplitProcessClient,
  mode: 'prompt' | '!' | '!!',
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const glyph = mode === 'prompt' ? '❯' : mode
  await waitForFrame(client, frame => {
    const first = composerRows(frame)[0] ?? ''
    if (glyph === '!' && first.startsWith('!!')) return false
    if (!first.startsWith(glyph)) return false
    const body = first.slice(glyph.length).replace(/[\s.…·]+$/u, '').trim()
    return body === '' || /^[…·]+$/u.test(body)
  }, label, timeoutMs)
}

async function enterShellMode(
  client: SplitProcessClient,
  mode: '!' | '!!',
  label: string,
): Promise<void> {
  await waitForEmptyMode(client, 'prompt', `${label}: empty prompt`)
  await client.type('!')
  await waitForEmptyMode(client, '!', `${label}: painted ! mode`)
  if (mode === '!!') {
    await client.type('!')
    await waitForEmptyMode(client, '!!', `${label}: painted !! mode`)
  }
}

async function submitShellCommand(
  client: SplitProcessClient,
  mode: '!' | '!!',
  command: string,
  draftNeedle: string,
  label: string,
): Promise<void> {
  await enterShellMode(client, mode, label)
  await client.type(command)
  await waitForFrame(
    client,
    frame => splitFrame(frame).composer.includes(draftNeedle),
    `${label}: painted command draft`,
    30_000,
  )
  await client.press('Enter')
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((part: Record<string, any>) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: Record<string, any>) => String(part.text))
    .join('\n')
}

function userMessageText(event: SessionEvent): string | undefined {
  if (event.type !== 'user/message') return undefined
  const data = event.data as Record<string, any> | undefined
  if (data?.source?.kind !== 'user' || !Array.isArray(data.content)) return undefined
  return contentText(data.content)
}

function humanUserTexts(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => {
    const text = userMessageText(event)
    return text === undefined ? [] : [text]
  })
}

function markerInDurableUserSink(events: readonly SessionEvent[], marker: string): boolean {
  for (const event of events) {
    const data = event.data as Record<string, any> | undefined
    if (event.type === 'user/message' && contentText(data?.content).includes(marker)) return true
    if (event.type === 'agent/inbox/spliced' && Array.isArray(data?.inserted)) {
      if (data.inserted.some((msg: Record<string, any>) => contentText(msg?.content).includes(marker))) return true
    }
  }
  return false
}

async function waitForCompletedUserShellTurn(
  scene: SplitProcessScene,
  sessionId: string,
  afterIndex: number,
  marker: string,
  label: string,
): Promise<{ userEvent: SessionEvent; userText: string }> {
  const userEvent = await scene.waitForSessionEvent(
    sessionId,
    afterIndex,
    event => {
      const text = userMessageText(event)
      return text !== undefined && text.includes(marker)
    },
    `${label}: durable human shell user/message`,
  )
  const userSeq = userEvent.seq
  expect(userSeq, `${label}: durable user sequence`).toBeTypeOf('number')
  const eventsAtUser = scene.sessionEvents(sessionId) ?? []
  const turnStart = eventsAtUser
    .filter(event => event.type === 'turn/start'
      && typeof (event.data as Record<string, any>)?.turn === 'number'
      && typeof event.seq === 'number'
      && event.seq < userSeq!)
    .at(-1)
  expect(turnStart, `${label}: enclosing turn/start before user/message`).toBeDefined()
  const turn = (turnStart!.data as Record<string, any>).turn as number
  const endedBeforeUser = eventsAtUser.some(event => event.type === 'turn/end'
    && (event.data as Record<string, any>)?.turn === turn
    && typeof event.seq === 'number'
    && event.seq <= userSeq!)
  expect(endedBeforeUser, `${label}: enclosing turn ${String(turn)} was already ended before user/message`).toBe(false)
  const assistantEvent = await scene.waitForSessionEvent(
    sessionId,
    0,
    event => event.type === 'assistant/message'
      && (event.data as Record<string, any>)?.turn === turn
      && typeof event.seq === 'number'
      && event.seq > userSeq!,
    `${label}: assistant/message for turn ${String(turn)} after user/message`,
  )
  const assistantSeq = assistantEvent.seq!
  await scene.waitForSessionEvent(
    sessionId,
    0,
    event => event.type === 'turn/end'
      && (event.data as Record<string, any>)?.turn === turn
      && (event.data as Record<string, any>)?.reason?.kind === 'completed'
      && typeof event.seq === 'number'
      && event.seq > assistantSeq,
    `${label}: turn/end completed for turn ${String(turn)} after assistant/message`,
  )
  return { userEvent, userText: userMessageText(userEvent)! }
}

async function waitForLocalShellSettled(
  client: SplitProcessClient,
  uniqueMarker: string,
  expectedOutcome: string | RegExp,
  label: string,
  timeoutMs = 60_000,
): Promise<string> {
  return await waitForFrame(client, frame => {
    const lines = frame.split('\n')
    const indexes = lines.flatMap((line, index) => line.includes('Shell') && line.includes(uniqueMarker) ? [index] : [])
    return indexes.some(index => {
      if (lines[index + 1]?.includes('$ ') !== true) return false
      const bodyLines = lines.slice(index + 2, index + 5)
      return bodyLines.some(outcomeLine => typeof expectedOutcome === 'string'
        ? outcomeLine.includes(expectedOutcome)
        : expectedOutcome.test(outcomeLine))
    })
  }, `${label}: settled local Shell Card`, timeoutMs)
}

async function assertExpandedLocalShellFacts(
  client: SplitProcessClient,
  expectedFacts: readonly (string | RegExp)[],
  label: string,
): Promise<string> {
  await client.press('Ctrl+O')
  try {
    return await waitForFrame(
      client,
      frame => expectedFacts.every(fact => typeof fact === 'string' ? frame.includes(fact) : fact.test(frame)),
      `${label}: expanded Shell facts`,
      30_000,
    )
  } finally {
    await client.press('Ctrl+O')
  }
}

async function disposeScene(scene: SplitProcessScene, primary: unknown): Promise<void> {
  try {
    await scene.dispose()
  } catch (cleanupError) {
    if (primary !== undefined) {
      throw new AggregateError([primary, cleanupError], 'host-shell failed and Scene cleanup also failed')
    }
    throw cleanupError
  }
}

test('executes Host shell modes and bounds results under the selected execution policy', async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const hostHome = scene.installation.base.env.HOME
    expect(hostHome, 'Scene installation must expose isolated Host HOME').toBeTypeOf('string')
    const canonicalHostHome = realpathSync(hostHome!)

    const shellWorkspace = join(scene.workDir, 'shell-workspace')
    const outsideWorkspace = join(scene.workDir, 'outside-workspace')
    const clientHome = join(scene.workDir, 'shell-exec-client-home')
    const clientCwd = join(scene.workDir, 'shell-exec-client-cwd')
    for (const dir of [shellWorkspace, outsideWorkspace, clientHome, clientCwd]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    const canonicalWorkspace = realpathSync(shellWorkspace)
    const canonicalOutside = realpathSync(outsideWorkspace)
    const canonicalClientHome = realpathSync(clientHome)
    const canonicalClientCwd = realpathSync(clientCwd)
    expect(canonicalClientHome).not.toBe(canonicalHostHome)
    expect(canonicalClientCwd).not.toBe(canonicalWorkspace)
    expect(relative(canonicalWorkspace, canonicalOutside).startsWith(`..${sep}`)).toBe(true)
    expect(relative(canonicalHostHome, canonicalOutside).startsWith(`..${sep}`)).toBe(true)

    const hostFileMarker = 'HOST_SHELL_SCOPE_FILE_MARKER'
    const clientPoisonMarker = 'CLIENT_SHELL_POISON_MARKER'
    writeFileSync(join(canonicalWorkspace, 'shell-scope-host.txt'), `${hostFileMarker}\n`, { mode: 0o600 })
    writeFileSync(join(canonicalClientCwd, 'shell-scope-host.txt'), `${clientPoisonMarker}\n`, { mode: 0o600 })
    writeFileSync(join(canonicalClientCwd, 'shell-scope-client.txt'), `${clientPoisonMarker}\n`, { mode: 0o600 })

    // ── A. Bypass generation & live Session locality ────────────────────────
    const bypassHost = await scene.startHost({ scenario: 'shell-execution' })
    expect(bypassHost.workloadRoot).toBeTypeOf('string')
    const bypassHostPid = bypassHost.ready.localHost?.hostPid
    const bypassHostInstanceId = bypassHost.ready.localHost?.instanceId

    const bypassSeed = await waitForC1WorkEvent(
      bypassHost.workloadRoot!,
      event => event.kind === 'f1-host-session-created' && event.sessionId === 'shell-execution-session',
      'bypass Host seeded Session',
    )
    expect(bypassSeed.cwd).toBe(canonicalWorkspace)
    const bypassSessionId = String(bypassSeed.sessionId)

    const clientA = await scene.startClient({
      label: 'shell-exec-bypass',
      cwd: clientCwd,
      home: clientHome,
      sessionId: bypassSessionId,
    })
    expect(clientA.ready.hostPid).toBe(bypassHostPid)
    expect(clientA.ready.instanceId).toBe(bypassHostInstanceId)
    expect(clientA.ready.businessPid).not.toBe(bypassHostPid)
    await clientA.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === bypassSessionId,
      'bypass Client mounted seeded Session',
    )

    const siblingReleaseFile = process.env.SPLIT_VITEST_PROCESS_PROBE_SIBLING_RELEASE
    if (siblingReleaseFile !== undefined && siblingReleaseFile !== '') {
      await scene.report('process-probe-sibling-ready', {
        workerPid: process.pid,
        hostPid: clientA.ready.hostPid,
        hostInstanceId: clientA.ready.instanceId,
        clientId: clientA.clientId,
        clientSessionId: clientA.sessionId,
        businessPid: clientA.ready.businessPid,
      })
      const started = Date.now()
      while (!existsSync(siblingReleaseFile)) {
        if (Date.now() - started >= 300_000) {
          throw new Error(`process-probe sibling release timed out: ${siblingReleaseFile}`)
        }
        await sleep(50)
      }
      await scene.report('process-probe-sibling-released', { workerPid: process.pid })
    }

    // A2. `!` Host locality, raw Bash background exit, independent stderr & exit 7
    const execStdoutMarker = 'SHELL_EXEC_STDOUT_MARKER'
    const execStderrMarker = 'SHELL_EXEC_STDERR_MARKER'
    const beforeExec = (scene.sessionEvents(bypassSessionId) ?? []).length
    const execCmd = [
      `printf '${execStdoutMarker}\\n'`,
      `printf 'CWD=%s\\nHOME=%s\\nVAR=%s\\n' "$(pwd -P)" "$HOME" "$WORKSPACE_COMPLETION_HOST"`,
      'workspace-command-host',
      'cat shell-scope-host.txt',
      `printf '${execStderrMarker}\\n' >&2`,
      '(exit 7) & p=$!; wait "$p"; code=$?; printf "CHILD_EXIT=%s\\n" "$code"; exit "$code"',
    ].join('; ')
    await submitShellCommand(clientA, '!', execCmd, 'CHILD_EXIT=', 'bypass ! locality and raw Bash')
    const { userText: execResult } = await waitForCompletedUserShellTurn(
      scene,
      bypassSessionId,
      beforeExec,
      execStdoutMarker,
      'bypass ! locality and raw Bash',
    )
    const bypassPolicy = await waitForC1WorkEvent(
      bypassHost.workloadRoot!,
      event => event.kind === 'f1-host-effective-shell-policy' && event.agentId === bypassSessionId,
      'bypass effective shell policy',
    )
    expect(bypassPolicy.localShellSandbox).toBe('bypass')

    expect(humanUserTexts(scene.sessionEvents(bypassSessionId) ?? []).filter(t => t.includes(execStdoutMarker))).toHaveLength(1)
    expect(execResult).toContain(`CWD=${canonicalWorkspace}`)
    expect(execResult).toContain(`HOME=${canonicalHostHome}`)
    expect(execResult).toContain('VAR=host-fixture')
    expect(execResult).toContain('host-fixture-command')
    expect(execResult).toContain(hostFileMarker)
    expect(execResult).toContain('[stderr]')
    expect(execResult).toContain(execStderrMarker)
    expect(execResult).toContain('CHILD_EXIT=7')
    expect(execResult).toContain('[exit 7]')
    expect(execResult).not.toContain(clientPoisonMarker)
    expect(execResult).not.toContain(canonicalClientHome)
    expect(execResult).not.toContain(canonicalClientCwd)
    expect(execResult).not.toContain('client-fixture')

    // A3. `!!` Host signal outcome — card-only, no durable context, Host survives
    const signalMarker = 'SHELL_LOCAL_SIGTERM_MARKER'
    const humanCountBeforeSignal = humanUserTexts(scene.sessionEvents(bypassSessionId) ?? []).length
    const sessionsBeforeSignal = [...await scene.sessionIds()].sort()
    await submitShellCommand(
      clientA,
      '!!',
      `printf '${signalMarker}\\n'; pwd -P; kill -TERM "$$"`,
      'kill -TERM',
      'bypass !! signal outcome',
    )
    await waitForLocalShellSettled(clientA, signalMarker, '[signal SIGTERM]', 'bypass !! signal outcome')
    await assertExpandedLocalShellFacts(
      clientA,
      [signalMarker, canonicalWorkspace, '[signal SIGTERM]'],
      'bypass !! signal outcome',
    )
    await waitForLocalShellSettled(clientA, signalMarker, '[signal SIGTERM]', 'bypass !! folded restoration')
    const eventsAfterSignal = scene.sessionEvents(bypassSessionId) ?? []
    expect(humanUserTexts(eventsAfterSignal)).toHaveLength(humanCountBeforeSignal)
    expect(markerInDurableUserSink(eventsAfterSignal, signalMarker)).toBe(false)
    expect([...await scene.sessionIds()].sort()).toEqual(sessionsBeforeSignal)

    // A4. Live multiline Tab completion via bracketed paste (ENTRY_GATE fact 1)
    await enterShellMode(clientA, '!', 'live multiline completion')
    await clientA.paste('printf ready\ncat shell-scope-')
    const pastedFrame = await waitForFrame(
      clientA,
      frame => {
        const rows = composerRows(frame)
        return rows.some(row => row.includes('printf ready'))
          && rows.some(row => row.includes('cat shell-scope-'))
      },
      'live multiline pasted draft',
      30_000,
    )
    const pastedRows = composerRows(pastedFrame)
    const secondLine = pastedRows.find(row => row.includes('cat shell-scope-')) ?? ''
    expect(secondLine.startsWith('!')).toBe(false)
    const beforeTab = splitFrame(pastedFrame)
    expect(beforeTab.composer).not.toContain('shell-scope-host.txt')
    expect(beforeTab.below).not.toContain('shell-scope-host.txt')

    await clientA.press('Tab')
    let offeredKind: 'applied' | 'menu' | undefined
    let offeredParts = { composer: '', below: '' }
    await waitForCondition(async () => {
      const parts = splitFrame(await clientA.text())
      if (parts.composer.includes('shell-scope-host.txt')) {
        offeredKind = 'applied'
        offeredParts = parts
        return true
      }
      if (parts.below.includes('shell-scope-host.txt')) {
        offeredKind = 'menu'
        offeredParts = parts
        return true
      }
      return false
    }, 'live multiline Tab Host offer', 30_000)
    expect(offeredParts.composer).not.toContain('shell-scope-client.txt')
    expect(offeredParts.below).not.toContain('shell-scope-client.txt')
    if (offeredKind === 'menu') {
      const beforeAccept = offeredParts.composer
      await clientA.press('Tab')
      await waitForFrame(
        clientA,
        frame => {
          const parts = splitFrame(frame)
          return parts.composer !== beforeAccept && parts.composer.includes('shell-scope-host.txt')
        },
        'live multiline Tab accept',
        30_000,
      )
    }
    const afterMultilineAccept = splitFrame(await clientA.text())
    expect(afterMultilineAccept.composer).toContain('printf ready')
    expect(afterMultilineAccept.composer).toContain('shell-scope-host.txt')
    expect(afterMultilineAccept.composer).not.toContain('shell-scope-client.txt')
    await clientA.press('Ctrl+C')
    await waitForEmptyMode(clientA, 'prompt', 'live multiline draft cleared back to prompt')

    // A5. Bounded large output (>64KiB each stream)
    const largeBegin = 'SHELL_LARGE_BEGIN_MARKER'
    const largeStdoutTail = 'SHELL_LARGE_STDOUT_TAIL_MARKER'
    const largeStderrTail = 'SHELL_LARGE_STDERR_TAIL_MARKER'
    const beforeLarge = (scene.sessionEvents(bypassSessionId) ?? []).length
    const largeCmd = [
      "printf 'SHELL_LARGE_%s\\n' BEGIN_MARKER",
      "for ((i=0;i<400;i++)); do printf '%200s\\n' ''; done",
      "for ((i=0;i<400;i++)); do printf '%200s\\n' '' >&2; done",
      "printf 'SHELL_LARGE_%s\\n' STDOUT_TAIL_MARKER",
      "printf 'SHELL_LARGE_%s\\n' STDERR_TAIL_MARKER >&2",
    ].join('; ')
    await submitShellCommand(clientA, '!', largeCmd, 'STDERR_TAIL_MARKER', 'bypass ! large output')
    const { userText: largeResult } = await waitForCompletedUserShellTurn(
      scene,
      bypassSessionId,
      beforeLarge,
      largeStdoutTail,
      'bypass ! large output',
    )
    expect(humanUserTexts(scene.sessionEvents(bypassSessionId) ?? []).filter(t => t.includes(largeStdoutTail))).toHaveLength(1)
    expect(largeResult).toContain('stdout truncated')
    expect(largeResult).toContain('stderr truncated')
    expect(largeResult).toContain(largeStdoutTail)
    expect(largeResult).toContain(largeStderrTail)
    expect(largeResult).toContain('Host-local')
    expect(largeResult).not.toContain(largeBegin)
    expect(largeResult).toContain('[exit 0]')
    expect(Buffer.byteLength(largeResult, 'utf8')).toBeLessThan(200 * 1024)
    const spillMatches = [...largeResult.matchAll(/^(stdout|stderr) spill \(Host-local\): (.+)$/gmu)]
    const hostTmpRoot = realpathSync(scene.installation.base.env.TMPDIR ?? tmpdir())
    const expectedSpillPrefix = `dsh-subprocess-${String(bypassHostPid)}-`
    for (const match of spillMatches) {
      const stream = match[1]!
      const spillPath = match[2]!.trim()
      expect(existsSync(spillPath), `${stream} spill locator must exist: ${spillPath}`).toBe(true)
      const realSpill = realpathSync(spillPath)
      const spillStat = lstatSync(realSpill)
      expect(spillStat.isFile() && !spillStat.isSymbolicLink(), `${stream} spill must be a regular file`).toBe(true)
      if (typeof process.getuid === 'function') {
        expect(spillStat.uid, `${stream} spill must be owned by current user`).toBe(process.getuid())
      }
      const inScene = !relative(scene.workDir, realSpill).startsWith(`..${sep}`) && relative(scene.workDir, realSpill) !== '..'
      const inHostSubprocessTmp = !relative(hostTmpRoot, realSpill).startsWith(`..${sep}`)
        && basename(realSpill).startsWith(expectedSpillPrefix)
      expect(inScene || inHostSubprocessTmp, `${stream} spill must belong to this Host/Scene: ${realSpill}`).toBe(true)
      expect(relative(canonicalClientCwd, realSpill).startsWith(`..${sep}`)).toBe(true)
      expect(relative(canonicalClientHome, realSpill).startsWith(`..${sep}`)).toBe(true)
      const spillBody = readFileSync(realSpill, 'utf8')
      const expectedTail = stream === 'stdout' ? largeStdoutTail : largeStderrTail
      expect(spillBody).toContain(expectedTail)
    }

    // A6. Bypass outside-workspace positive control (ENTRY_GATE fact 2 prerequisite)
    const allowedByBypass = join(canonicalOutside, 'allowed-by-bypass')
    const deniedBySandbox = join(canonicalOutside, 'denied-by-sandbox')
    expect(existsSync(allowedByBypass)).toBe(false)
    expect(existsSync(deniedBySandbox)).toBe(false)
    const bypassOutsideMarker = 'SHELL_BYPASS_OUTSIDE_OK'
    const beforeOutside = (scene.sessionEvents(bypassSessionId) ?? []).length
    await submitShellCommand(
      clientA,
      '!',
      `printf '${bypassOutsideMarker}\\n' > ${shellQuote(allowedByBypass)}; printf '${bypassOutsideMarker}\\n'`,
      'allowed-by-bypass',
      'bypass ! outside write',
    )
    const { userText: outsideResult } = await waitForCompletedUserShellTurn(
      scene,
      bypassSessionId,
      beforeOutside,
      bypassOutsideMarker,
      'bypass ! outside write',
    )
    expect(outsideResult).toContain('[exit 0]')
    expect(readFileSync(allowedByBypass, 'utf8')).toBe(`${bypassOutsideMarker}\n`)

    await clientA.exitGracefully()
    const bypassStatusAfter = await scene.hostStatus(bypassHost)
    expect(bypassStatusAfter.localHost?.hostPid).toBe(bypassHostPid)
    expect(bypassStatusAfter.localHost?.instanceId).toBe(bypassHostInstanceId)
    await scene.stopHost(bypassHost)

    // ── B. Sandbox generation on the same Scene ─────────────────────────────
    const sandboxHost = await scene.startHost({ scenario: 'shell-sandbox' })
    expect(sandboxHost.workloadRoot).toBeTypeOf('string')
    const sandboxHostPid = sandboxHost.ready.localHost?.hostPid
    const sandboxHostInstanceId = sandboxHost.ready.localHost?.instanceId
    expect(sandboxHostInstanceId).not.toBe(bypassHostInstanceId)

    const sandboxSeed = await waitForC1WorkEvent(
      sandboxHost.workloadRoot!,
      event => event.kind === 'f1-host-session-created' && event.sessionId === 'shell-sandbox-session',
      'sandbox Host seeded Session',
    )
    expect(sandboxSeed.cwd).toBe(canonicalWorkspace)
    const sandboxSessionId = String(sandboxSeed.sessionId)

    const sandboxClient = await scene.startClient({
      label: 'shell-exec-sandbox',
      cwd: clientCwd,
      home: clientHome,
      sessionId: sandboxSessionId,
    })
    expect(sandboxClient.ready.hostPid).toBe(sandboxHostPid)
    expect(sandboxClient.ready.instanceId).toBe(sandboxHostInstanceId)
    await sandboxClient.waitForSurfaceStatus(
      record => record.sessionOpen === true && record.openSessionId === sandboxSessionId,
      'sandbox Client mounted seeded Session',
    )

    // Trigger one ordinary prompt to prove effective sandbox policy via official agent/status
    const policyPromptMarker = 'sandbox-policy-check'
    const beforePolicyPrompt = (scene.sessionEvents(sandboxSessionId) ?? []).length
    await waitForEmptyMode(sandboxClient, 'prompt', 'sandbox policy check empty prompt')
    await sandboxClient.type(policyPromptMarker)
    await waitForFrame(sandboxClient, frame => splitFrame(frame).composer.includes(policyPromptMarker), 'sandbox policy prompt draft')
    await sandboxClient.press('Enter')
    await waitForCompletedUserShellTurn(scene, sandboxSessionId, beforePolicyPrompt, policyPromptMarker, 'sandbox policy check turn')
    const sandboxPolicy = await waitForC1WorkEvent(
      sandboxHost.workloadRoot!,
      event => event.kind === 'f1-host-effective-shell-policy' && event.agentId === sandboxSessionId,
      'sandbox effective shell policy',
    )
    expect(sandboxPolicy.localShellSandbox).toBe('sandbox')
    expect(existsSync(allowedByBypass)).toBe(true)
    expect(existsSync(deniedBySandbox)).toBe(false)

    // B2. `!!` sandbox allow inside Session workspace
    const sandboxAllowedFile = join(canonicalWorkspace, 'sandbox-allowed')
    const sandboxAllowMarker = 'SHELL_SANDBOX_ALLOW_MARKER'
    const humanCountBeforeSandboxShell = humanUserTexts(scene.sessionEvents(sandboxSessionId) ?? []).length
    await submitShellCommand(
      sandboxClient,
      '!!',
      `printf '${sandboxAllowMarker}\\n' > ${shellQuote(sandboxAllowedFile)}; cat ${shellQuote(sandboxAllowedFile)}`,
      'sandbox-allowed',
      'sandbox !! workspace allow',
    )
    await waitForLocalShellSettled(sandboxClient, sandboxAllowMarker, '[exit 0]', 'sandbox !! workspace allow')
    expect(readFileSync(sandboxAllowedFile, 'utf8')).toBe(`${sandboxAllowMarker}\n`)
    const eventsAfterAllow = scene.sessionEvents(sandboxSessionId) ?? []
    expect(humanUserTexts(eventsAfterAllow)).toHaveLength(humanCountBeforeSandboxShell)
    expect(markerInDurableUserSink(eventsAfterAllow, sandboxAllowMarker)).toBe(false)

    // B3. `!!` sandbox deny against positively writable outside sibling
    const sandboxDenyMarker = 'SHELL_SANDBOX_DENY_MARKER'
    await submitShellCommand(
      sandboxClient,
      '!!',
      `printf '${sandboxDenyMarker}\\n'; touch ${shellQuote(deniedBySandbox)}`,
      'denied-by-sandbox',
      'sandbox !! outside deny',
    )
    await waitForLocalShellSettled(sandboxClient, sandboxDenyMarker, /\[exit [1-9]\d*\]/u, 'sandbox !! outside deny')
    await assertExpandedLocalShellFacts(
      sandboxClient,
      [sandboxDenyMarker, 'sandbox denied', /\[exit [1-9]\d*\]/u],
      'sandbox !! outside deny',
    )
    await waitForLocalShellSettled(sandboxClient, sandboxDenyMarker, /\[exit [1-9]\d*\]/u, 'sandbox !! deny folded')
    expect(existsSync(deniedBySandbox)).toBe(false)
    expect(existsSync(sandboxAllowedFile)).toBe(true)
    expect(existsSync(allowedByBypass)).toBe(true)
    const eventsAfterDeny = scene.sessionEvents(sandboxSessionId) ?? []
    expect(humanUserTexts(eventsAfterDeny)).toHaveLength(humanCountBeforeSandboxShell)
    expect(markerInDurableUserSink(eventsAfterDeny, sandboxDenyMarker)).toBe(false)

    await sandboxClient.exitGracefully()
    const sandboxStatusAfter = await scene.hostStatus(sandboxHost)
    expect(sandboxStatusAfter.localHost?.hostPid).toBe(sandboxHostPid)
    expect(sandboxStatusAfter.localHost?.instanceId).toBe(sandboxHostInstanceId)
    await scene.stopHost(sandboxHost)
  } catch (error) {
    primary = error
    throw error
  } finally {
    await disposeScene(scene, primary)
  }
})
