import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { parse as parseYaml } from 'yaml'
import { test } from 'vitest'

import {
  clientCatalogAppliedEpoch,
  createSplitProcessScene,
  type SessionEvent,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  waitForClientCatalogAppliedAfter,
} from '../../../support/split-process-fixture.ts'
import {
  attachmentObjectPath,
  attachmentRefs,
  auditControlledTrace,
  classifyDisconnectSettlements,
  dispatchContentText,
  dispatchErrorCode,
  dispatchJsonContent,
  dispatchMethod,
  dispatchParams,
  imageDimensions,
  nextTurnEnd,
  parseCapabilityPermissions,
  turnPromptAnchor,
} from '../../../support/macos-cua-parity-audit.mjs'

const CUA_SETTINGS_PACKAGE = '@deepseek-ai/dsh-cua'
const CUA_MACOS_PACKAGE = '@deepseek-ai/dsh-cua-macos'
const CUA_PRESET = 'ptc'
const TEXTEDIT_BUNDLE = 'com.apple.TextEdit'
const REQUIRED_CASES = ['MAC09-01', 'MAC09-02', 'MAC09-03', 'MAC09-04', 'MAC09-05', 'MAC09-06', 'MAC09-07', 'MAC09-08', 'MAC09-09', 'MAC09-10', 'MAC09-11', 'MAC09-12'] as const
/** Read-only sampling interval for bounded condition waits. */
const POLL_INTERVAL_MS = 50

const TIMEOUTS = {
  mount: 120_000,
  paint: 120_000,
  process: 60_000,
  turn: 480_000,
  consent: 900_000,
  screenshot: 240_000,
}

class CuaNotVerifiedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CuaNotVerifiedError'
  }
}

interface CuaReport {
  schemaVersion: number
  lane: string
  status: 'PASS' | 'FAIL' | 'NOT_VERIFIED' | 'RUNNING'
  activeCase?: string
  candidate: Record<string, unknown>
  rows: Array<Record<string, unknown>>
  primarySessions?: Record<string, string>
  macos02Preset?: Record<string, string>
  macos07?: Record<string, unknown>
  macos11Quiesce?: Record<string, unknown>
  permissionStorage?: Record<string, unknown>
  archive?: Record<string, unknown>
  cleanup?: string
  error?: string
  textEdit?: Record<string, unknown>
  helperAppPath?: string
  helper?: CuaHelperFacts
  composedModel?: Record<string, unknown>
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function sha16(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function gitRevision(): string {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000 })
  assert(result.status === 0, 'the checkout HEAD revision could not be read for the CUA report')
  return result.stdout.trim()
}

async function waitFor<T>(probe: () => T | undefined | false, label: string, timeoutMs = TIMEOUTS.mount): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(POLL_INTERVAL_MS)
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

function processTable(): Array<{ pid: number; ppid: number; started: string; command: string }> {
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,lstart=,command='], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, LC_ALL: 'C' } })
  assert(result.status === 0, 'ps failed while reading the qualification process table')
  const rows: Array<{ pid: number; ppid: number; started: string; command: string }> = []
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/u.exec(line)
    if (match === null) continue
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), started: match[3].replace(/\s+/gu, ' '), command: match[4] })
  }
  return rows
}

function processStarted(pid: number): string | undefined {
  return processTable().find(row => row.pid === pid)?.started
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true
    throw error
  }
}

function textEditPids(): number[] {
  const result = spawnSync('pgrep', ['-x', 'TextEdit'], { encoding: 'utf8', timeout: 10_000 })
  if (result.status !== 0) return []
  return result.stdout.split('\n').map(line => Number(line.trim())).filter(pid => Number.isSafeInteger(pid) && pid > 0)
}

function processIsTextEdit(pid: number, started: string): boolean {
  const row = processTable().find(candidate => candidate.pid === pid)
  return row !== undefined && row.started === started && /(?:^|\/)TextEdit(?:\s|$)/u.test(row.command.trim())
}

async function openBlankTextEdit(workRoot: string): Promise<{ pid: number; started: string; file: string; runToken: string; before: number[] }> {
  const directory = join(workRoot, 'textedit')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const runToken = `cua-blank-${randomUUID().slice(0, 8)}`
  const file = join(directory, `${runToken}.txt`)
  writeFileSync(file, '', { mode: 0o600 })
  const before = new Set(textEditPids())
  const opened = spawnSync('open', ['-na', 'TextEdit', file], { encoding: 'utf8', timeout: 30_000 })
  assert(opened.status === 0, `the controlled TextEdit document could not be opened: ${(opened.stderr ?? '').slice(-500)}`)
  const pid = await waitFor(() => {
    const created = textEditPids().filter(candidate => !before.has(candidate))
    return created.length === 1 ? created[0] : undefined
  }, 'ONE new TextEdit instance for the qualification', TIMEOUTS.process)
  const started = processStarted(pid)
  assert(started !== undefined, 'the qualification TextEdit instance has no kernel start identity')
  return { file, runToken, pid, started, before: [...before] }
}

async function stopBlankTextEdit(textEdit: { pid: number; started: string } | undefined): Promise<string[]> {
  if (textEdit === undefined) return []
  const errors: string[] = []
  if (alive(textEdit.pid) && !processIsTextEdit(textEdit.pid, textEdit.started)) {
    errors.push(`the qualification TextEdit pid ${String(textEdit.pid)} no longer has this run's kernel start identity; refusing to signal it`)
    return errors
  }
  if (alive(textEdit.pid)) {
    try { process.kill(textEdit.pid, 'SIGTERM') } catch { /* already gone */ }
    try {
      await waitFor(() => (!alive(textEdit.pid) ? true : undefined), 'the qualification TextEdit instance stops', 15_000)
    } catch {
      if (!processIsTextEdit(textEdit.pid, textEdit.started)) {
        errors.push(`the qualification TextEdit pid ${String(textEdit.pid)} changed kernel identity before SIGKILL; refusing to signal it`)
      } else {
        try { process.kill(textEdit.pid, 'SIGKILL') } catch { /* already gone */ }
        try {
          await waitFor(() => (!alive(textEdit.pid) ? true : undefined), 'the qualification TextEdit instance is reaped', 10_000)
        } catch {
          errors.push(`the qualification TextEdit pid ${String(textEdit.pid)} survived cleanup`)
        }
      }
    }
  }
  return errors
}

function eventsOf(scene: SplitProcessScene, sessionId: string): SessionEvent[] {
  try {
    return scene.sessionEvents(sessionId) ?? []
  } catch {
    return []
  }
}

function cuaDispatches(events: SessionEvent[], afterIndex: number): Record<string, any>[] {
  return events.slice(afterIndex)
    .filter(event => event.type === 'tool/ptc-dispatch-start' && event.data?.name === 'cua')
    .map(event => event.data as Record<string, any>)
}

function cuaResults(events: SessionEvent[], afterIndex: number): Record<string, any>[] {
  return events.slice(afterIndex)
    .filter(event => event.type === 'tool/ptc-dispatch' && event.data?.name === 'cua')
    .map(event => event.data as Record<string, any>)
}

async function waitCuaResult(scene: SplitProcessScene, sessionId: string, subCallId: string, label: string, timeoutMs = TIMEOUTS.consent): Promise<{ result: Record<string, any>; events: SessionEvent[] }> {
  return await waitFor(() => {
    const events = eventsOf(scene, sessionId)
    const result = cuaResults(events, 0).find(item => item.subCallId === subCallId)
    return result === undefined ? undefined : { result, events }
  }, label, timeoutMs)
}

async function waitTurnEnd(scene: SplitProcessScene, sessionId: string, prompt: { index: number }, label: string, timeoutMs = TIMEOUTS.turn): Promise<{ index: number; events: SessionEvent[] }> {
  return await waitFor(() => nextTurnEnd(eventsOf(scene, sessionId), prompt), label, timeoutMs)
}

async function findSessionPrompt(scene: SplitProcessScene, token: string, label: string, timeoutMs = TIMEOUTS.turn): Promise<{ sessionId: string; events: SessionEvent[]; index: number }> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    for (const sessionId of await scene.sessionIds()) {
      const events = eventsOf(scene, sessionId)
      const index = events.findIndex(event => event.type === 'user/message' && JSON.stringify(event).includes(token))
      if (index >= 0) return { sessionId, events, index }
    }
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(POLL_INTERVAL_MS)
  }
}

async function waitFrame(
  client: SplitProcessClient,
  needle: string | ((frame: string) => boolean),
  label: string,
  timeoutMs = TIMEOUTS.mount,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  for (;;) {
    last = await client.text()
    const matched = typeof needle === 'string' ? last.includes(needle) : needle(last)
    if (matched) return last
    if (Date.now() >= deadline) {
      throw new Error(`${label}: frame did not match; frame=${JSON.stringify(last.slice(-2400))}`)
    }
    await sleep(POLL_INTERVAL_MS)
  }
}

async function waitFrameGone(client: SplitProcessClient, needle: string, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const frame = await client.text()
    if (!frame.includes(needle)) return
    if (Date.now() >= deadline) throw new Error(`${label}: ${JSON.stringify(needle)} stayed painted`)
    await sleep(POLL_INTERVAL_MS)
  }
}

function isComposer(frame: string): boolean {
  return !frame.startsWith('Settings ·') && /^❯/mu.test(frame)
}

async function waitComposer(client: SplitProcessClient, label: string, timeoutMs = TIMEOUTS.mount): Promise<string> {
  return await waitFrame(client, frame => frame.includes('type a message') || /^❯/mu.test(frame), label, timeoutMs)
}

function isComposerIdle(frame: string): boolean {
  const prompts = frame.split('\n').filter(line => line.trimStart().startsWith('❯'))
  const line = prompts.at(-1)
  return line !== undefined && /^❯[\s…]*$/u.test(line.trim())
}

async function waitComposerIdle(client: SplitProcessClient, label: string, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let stable = 0
  for (;;) {
    const frame = await client.text()
    if (isComposerIdle(frame)) {
      stable += 1
      if (stable >= 3) return frame
    } else {
      stable = 0
    }
    if (Date.now() >= deadline) throw new Error(`${label}: composer did not settle; frame=${JSON.stringify(frame.slice(-1800))}`)
    await sleep(POLL_INTERVAL_MS)
  }
}

/** Press Escape once and wait for the surface to paint the resulting state. */
async function pressEscapeOnce(client: SplitProcessClient, label: string, timeoutMs = 15_000): Promise<string> {
  const before = await client.text()
  await client.press('Escape')
  return await waitFrame(client, frame => frame !== before, `${label}: Escape transition`, timeoutMs)
}

async function returnToComposer(client: SplitProcessClient, label: string): Promise<void> {
  for (let step = 0; step < 14; step += 1) {
    if (isComposer(await client.text())) {
      await waitComposerIdle(client, label)
      return
    }
    await pressEscapeOnce(client, label)
  }
  const frame = await client.text()
  assert(isComposer(frame), `${label}: could not return to composer; frame=${JSON.stringify(frame.slice(-2000))}`)
  await waitComposerIdle(client, label)
}

async function sendCommand(client: SplitProcessClient, command: string, label: string): Promise<void> {
  await returnToComposer(client, label)
  await client.press('Ctrl+U')
  await client.submit(command)
  await waitComposerIdle(client, label)
}

async function sendPrompt(client: SplitProcessClient, scene: SplitProcessScene, prompt: string, label: string): Promise<{ sessionId: string; events: SessionEvent[]; index: number }> {
  const token = `[${label.replace(/[^A-Za-z0-9-]/gu, '-')}-${randomUUID().slice(0, 8)}]`
  const text = `${token} ${prompt}`
  await waitComposer(client, `${label} composer`)
  await client.submit(text)
  return await findSessionPrompt(scene, token, `${label} durable user message`, TIMEOUTS.turn)
}

async function promptAndWaitCua(
  client: SplitProcessClient,
  scene: SplitProcessScene,
  options: { sessionId?: string; prompt: string; label: string; method?: string; timeoutMs?: number },
): Promise<{ sessionId: string; afterIndex: number; dispatch: Record<string, any>; message: { sessionId: string; events: SessionEvent[]; index: number } }> {
  const message = await sendPrompt(client, scene, options.prompt, options.label)
  const sessionId = options.sessionId ?? message.sessionId
  const afterIndex = turnPromptAnchor(message as { index: number })
  const dispatch = await waitFor(() => cuaDispatches(eventsOf(scene, sessionId), afterIndex)
    .find(candidate => options.method === undefined || dispatchMethod(candidate) === options.method),
  `${options.label} official cua ${options.method ?? 'dispatch'}`, options.timeoutMs ?? TIMEOUTS.turn)
  return { sessionId, afterIndex, dispatch, message }
}

async function promptAndRequireNoCua(
  client: SplitProcessClient,
  scene: SplitProcessScene,
  options: { sessionId?: string; prompt: string; label: string },
): Promise<{ sessionId: string; message: { sessionId: string; events: SessionEvent[]; index: number }; turnIndex: number }> {
  const message = await sendPrompt(client, scene, options.prompt, options.label)
  const sessionId = options.sessionId ?? message.sessionId
  const afterIndex = turnPromptAnchor(message as { index: number })
  const turn = await waitTurnEnd(scene, sessionId, message, `${options.label} model turn completed`)
  const dispatches = cuaDispatches(turn.events, afterIndex)
  assert(dispatches.length === 0, `${options.label}: a non-CUA/non-enabled Session received ${String(dispatches.length)} official cua dispatch(es)`)
  return { sessionId, message, turnIndex: turn.index }
}

async function paintSurfaceId(client: SplitProcessClient, predicate: (record: Record<string, any>) => boolean, label: string): Promise<string> {
  const record = await client.waitForSurfaceStatus(predicate, label)
  assert(typeof record.openSessionId === 'string' && record.openSessionId !== '', `${label}: the surface status carried no open Session id`)
  return record.openSessionId
}

async function newSession(client: SplitProcessClient, scene: SplitProcessScene, label: string): Promise<string> {
  await returnToComposer(client, label)
  const before = new Set(await scene.sessionIds())
  const priorCatalogEpoch = clientCatalogAppliedEpoch(scene, client)
  await client.submit('/new')
  const sessionId = await paintSurfaceId(client, record => record.sessionOpen === true
    && typeof record.openSessionId === 'string' && !before.has(record.openSessionId), `${label} new Session paint`)
  await waitComposer(client, label)
  await waitComposerIdle(client, label)
  await waitForClientCatalogAppliedAfter(scene, client, priorCatalogEpoch,
    `${label}: new Session transition catalog refresh settled`)
  return sessionId
}

function isSearchFrame(frame: string, value: string): boolean {
  return frame.includes(`Search: ${value}`)
}

async function openManageComputerUse(client: SplitProcessClient, label: string): Promise<string> {
  await returnToComposer(client, `${label}: /plugins`)
  await client.press('Ctrl+U')
  await client.submit('/plugins')
  await waitFrame(client, frame => frame.includes('Settings · Plugins'), `${label}: Plugins page`, 30_000)
  await client.press('/')
  await waitFrame(client, frame => frame.includes('Enter apply'), `${label}: plugin search editing`, 10_000)
  await client.type('Computer Use')
  await waitFrame(client, frame => isSearchFrame(frame, 'Computer Use'), `${label}: search text`, 10_000)
  await client.press('Enter')
  await waitFrame(client, frame => !frame.includes('Enter apply'), `${label}: search applied`, 10_000)
  await client.press('Enter')
  await waitFrame(client, frame => frame.includes('Settings · Plugins · Details'), `${label}: plugin Details`, 15_000)
  let selected = await client.text()
  let found = />\s+Manage Computer Use…/u.test(selected)
  for (let step = 0; step < 8 && !found; step += 1) {
    const before = selected
    await client.press('Down')
    selected = await waitFrame(client, next => next !== before, `${label}: plugin action selection paint`, 10_000)
    found = />\s+Manage Computer Use…/u.test(selected)
  }
  assert(found, `${label}: Manage Computer Use action never selected; frame=${JSON.stringify(selected.slice(-2200))}`)
  await client.press('Enter')
  const frame = await waitFrame(client, next => next.includes('Settings · Tools · Computer Use'), `${label}: Computer Use settings page`, 30_000)
  return frame
}

async function enableComputerUse(client: SplitProcessClient, label: string): Promise<string> {
  const frame = await openManageComputerUse(client, label)
  await waitFrame(client, next => /Computer Use:\s*Disabled/u.test(next), `${label}: Disabled overview`, 15_000)
  await waitFrame(client, next => />\s+Enable Computer Use…/u.test(next), `${label}: Enable action selected`, 10_000)
  await client.press('Enter')
  await waitFrame(client, next => next.includes('Enable Computer Use?'), `${label}: Enable confirmation`, 15_000)
  await client.press('Enter')
  return await waitFrame(client, next => /Computer Use:\s*Enabled · provider ready/u.test(next)
    && !next.includes('Enable Computer Use?'), `${label}: Enabled provider ready overview`, 120_000)
}

async function disableComputerUse(client: SplitProcessClient, label: string): Promise<string> {
  const initial = await openManageComputerUse(client, label)
  await waitFrame(client, next => /Computer Use:\s*Enabled/u.test(next), `${label}: Enabled overview`, 15_000)
  let frame = initial
  for (let step = 0; step < 80; step += 1) {
    if (/>\s+Disable Computer Use…/u.test(frame)) break
    const before = frame
    await client.press('Down')
    frame = await waitFrame(client, next => next !== before, `${label}: Computer Use action selection paint`, 10_000)
  }
  assert(/>\s+Disable Computer Use…/u.test(frame), `${label}: Disable action never selected; frame=${JSON.stringify(frame.slice(-2200))}`)
  await client.press('Enter')
  await waitFrame(client, next => next.includes('Disable Computer Use?'), `${label}: Disable confirmation`, 15_000)
  await client.press('Enter')
  return await waitFrame(client, next => /Computer Use:\s*Disabled/u.test(next)
    && next.includes('Enable Computer Use'), `${label}: Disabled overview`, 60_000)
}

async function answerQuestion(client: SplitProcessClient, choice: 'allow' | 'deny', label: string): Promise<void> {
  const optionText = choice === 'allow' ? 'Allow for this session' : 'Deny'
  const frame = await waitFrame(client, next => next.includes('Allow computer use')
    && next.includes(optionText) && next.includes('[1]') && next.includes('[2]'), `${label}: consent question painted`, TIMEOUTS.consent)
  assert(frame.includes(`[${choice === 'allow' ? '1' : '2'}] ${optionText}`), `${label}: painted question has no ${optionText} option row`)
  await client.press(choice === 'allow' ? '1' : '2')
  await waitFrame(client, next => next.includes('Review your answer before submit'), `${label}: review seat`, 15_000)
  await client.press('Enter')
  await waitFrameGone(client, 'Allow computer use', `${label}: question closed`, 30_000)
}

function screenshotDisclosureRow(frame: string): { row: number; col: number } | undefined {
  const lines = frame.split('\n')
  const row = lines.findIndex(line => line.includes('cua · screenshot') && /[▶▸]/u.test(line))
  if (row < 0) return undefined
  return { row, col: lines[row].search(/[▶▸]/u) }
}

/**
 * The default Compact preset folds each settled turn into a Work span; Ctrl+O
 * expands the recent Work spans on the regular surface. The nested
 * `cua · screenshot` child's body then either follows the regular detail master
 * or, on the fullscreen surface, is opened by a click on its painted disclosure.
 */
async function revealScreenshotCard(client: SplitProcessClient, label: string): Promise<string> {
  await client.press('Ctrl+O')
  await waitFrame(client, frame => frame.includes('[IMAGE]')
    || frame.split('\n').some(line => line.includes('cua · ') && /[▶▸▼▾]/u.test(line)),
  `${label}: Work spans expanded`, TIMEOUTS.paint)
  for (let page = 0; page < 24; page += 1) {
    const frame = await client.text()
    if (frame.includes('[IMAGE]')) return frame
    const disclosure = screenshotDisclosureRow(frame)
    if (disclosure !== undefined) {
      await client.mouseClick(disclosure.col + 1, disclosure.row)
      await waitFrame(client, next => next.split('\n').some(line => line.includes('cua · screenshot') && /[▼▾]/u.test(line)),
        `${label}: nested screenshot disclosure expanded`, 15_000)
      return await waitFrame(client, next => next.includes('[IMAGE]'), `${label}: screenshot image identity row`, 15_000)
    }
    const before = frame
    await client.press('PageUp')
    await waitFrame(client, next => next !== before, `${label}: transcript page painted`, 10_000)
  }
  const last = await client.text()
  throw new Error(`${label}: nested cua · screenshot card was not found; frame=${JSON.stringify(last.slice(-2400))}`)
}

function resolvePackageJson(fromPackageJson: string, name: string): string | undefined {
  try {
    return createRequire(fromPackageJson).resolve(`${name}/package.json`)
  } catch {
    return undefined
  }
}

interface CuaHelperFacts {
  appPath: string
  providerVersion: string
  bundle: string
  receiptVersion: string
  teamId: string
  architectures: string[]
}

/** Verify the official installed macOS CUA helper the TCC facts belong to. */
function readCuaHelper(scene: SplitProcessScene): CuaHelperFacts {
  const official = resolvePackageJson(scene.installation.anchor, '@deepseek-ai/dsh-official-bundles')
  assert(official !== undefined, 'the pinned DSH distribution is missing @deepseek-ai/dsh-official-bundles')
  const web = resolvePackageJson(official, '@deepseek-ai/dsh-web-app')
  assert(web !== undefined, 'the pinned distribution has no official web-app package')
  const macos = resolvePackageJson(web, CUA_MACOS_PACKAGE)
  assert(macos !== undefined, 'the pinned DSH distribution is missing the macOS CUA provider')
  const packageDir = dirname(macos)
  const receipt = JSON.parse(readFileSync(join(packageDir, 'cua-helper.json'), 'utf8')) as {
    version?: string
    teamId?: string
    applications?: Array<{ architecture?: string; bundle?: string }>
  }
  const current = JSON.parse(readFileSync(join(packageDir, 'native', 'bin', `darwin-${process.arch}`, 'current.json'), 'utf8')) as { bundle?: string }
  assert(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/u.test(String(receipt.version ?? '')),
    `the CUA helper receipt carries no DSH-family version: ${JSON.stringify(receipt.version)}`)
  assert(typeof receipt.teamId === 'string' && receipt.teamId !== '', 'the CUA helper receipt has no team identifier')
  const expected = receipt.applications?.find(application => application.architecture === process.arch)
  assert(expected !== undefined && typeof expected.bundle === 'string',
    `the CUA helper receipt has no ${process.arch} application`)
  assert(current.bundle === expected.bundle, 'the CUA helper current.json does not select the package receipt bundle')
  const appPath = join(packageDir, 'native', 'bin', `darwin-${process.arch}`, expected.bundle, 'DSH Computer Use.app')
  assert(existsSync(appPath), `the signed CUA helper app is missing: ${appPath}`)
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', appPath], { encoding: 'utf8', timeout: 60_000 })
  assert(verify.status === 0,
    `the official CUA helper signature did not verify: ${(verify.stderr ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(-800)}`)
  const details = spawnSync('codesign', ['-d', '--verbose=2', appPath], { encoding: 'utf8', timeout: 60_000 })
  const detailText = `${details.stdout ?? ''}${details.stderr ?? ''}`
  assert(details.status === 0, 'the official CUA helper signature details could not be read')
  assert(detailText.includes('Authority=Developer ID Application'), 'the official CUA helper is not Developer ID signed')
  assert(detailText.includes(`TeamIdentifier=${receipt.teamId}`),
    `the official CUA helper team id does not match the package receipt ${receipt.teamId}`)
  const providerVersion = JSON.parse(readFileSync(macos, 'utf8')).version
  assert(providerVersion === scene.candidate.targetDshVersion,
    `the CUA provider package ${JSON.stringify(providerVersion)} != the pinned DSH ${scene.candidate.targetDshVersion}`)
  return {
    appPath,
    providerVersion: String(providerVersion),
    bundle: expected.bundle,
    receiptVersion: String(receipt.version),
    teamId: receipt.teamId,
    architectures: receipt.applications?.map(application => String(application.architecture ?? '')) ?? [],
  }
}

function dumpProfile(scene: SplitProcessScene): Record<string, any>[] {
  const bin = join(dirname(scene.installation.anchor), 'lib', 'bin.js')
  const env: Record<string, string> = { ...scene.installation.base.env }
  delete env.SPLIT_PROCESS_EXTRA_PATCH
  delete env.SPLIT_PROCESS_PROMPT_EVIDENCE
  const result = spawnSync(process.execPath, [bin, '--profile', 'pi-tui', '--dump-config'], {
    cwd: scene.installation.profileDir,
    env,
    encoding: 'utf8',
    timeout: TIMEOUTS.paint,
  })
  assert(result.status === 0, `the isolated profile did not compose (--dump-config exit ${String(result.status)}): ${(result.stderr ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(-1200)}`)
  const entries = parseYaml(result.stdout, { logLevel: 'silent' })
  assert(Array.isArray(entries), 'the composed profile tree is not a YAML array')
  return entries as Record<string, any>[]
}

function readCuaComposition(scene: SplitProcessScene): { enabled: boolean; providerRow: string; agentPreset: string } {
  const entries = dumpProfile(scene)
  const settings = entries.find(entry => entry?.id === 'ui-cua')
  const runtime = entries.find(entry => entry?.id === 'cua-runtime')
  assert(settings?.name === CUA_SETTINGS_PACKAGE, 'the profile has no official Computer Use settings row')
  assert(runtime?.name === '@deepseek-ai/dsh-cua/runtime-group' && Array.isArray(runtime.config),
    'the profile has no official Computer Use runtime group')
  const provider = runtime.config.find((entry: Record<string, any>) => entry?.id === 'cua-macos')
  assert(provider?.name === CUA_MACOS_PACKAGE && provider.config?.agentPreset === CUA_PRESET,
    'the profile has no official macOS CUA provider configured for PTC')
  return { enabled: settings.config?.enabled === true, providerRow: provider.name, agentPreset: provider.config.agentPreset }
}

function readComposedModel(scene: SplitProcessScene): Record<string, unknown> {
  const entries = dumpProfile(scene)
  const defaultModel = entries.find(entry => entry?.id === 'agent-default-model')
  const provider = defaultModel?.config?.provider
  const model = defaultModel?.config?.model
  assert(typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '',
    'the composed profile has no agent default provider/model')
  const route = entries.find(entry => entry?.id === 'llm-pi-ai' && entry?.config?.providers?.[provider] !== undefined)
  const routeEntry = route?.config?.providers?.[provider]
  assert(routeEntry !== undefined, `the composed profile does not declare the agent default model route ${provider}/${model}`)
  const modelEntry = routeEntry.models?.find((candidate: Record<string, any>) => candidate?.id === model)
  assert(modelEntry !== undefined, `the composed profile does not declare the agent default model ${provider}/${model}`)
  const modalities = Array.isArray(modelEntry.input) ? modelEntry.input : []
  assert(modalities.includes('image'), `the composed default model ${provider}/${model} does not declare image input`)
  const apiKeyEnv = routeEntry.apiKeyEnv
  assert(typeof apiKeyEnv === 'string' && apiKeyEnv !== '',
    `the composed default model route ${provider}/${model} declares no credential reference`)
  const credentialsPath = join(scene.installation.dshHome, '.credentials.yaml')
  assert(existsSync(credentialsPath), 'the isolated DSH home has no operator credentials file')
  const credentials = parseYaml(readFileSync(credentialsPath, 'utf8')) as { refs?: Record<string, unknown> }
  assert(credentials?.refs !== undefined && typeof credentials.refs === 'object' && !Array.isArray(credentials.refs)
    && credentials.refs[apiKeyEnv] !== undefined,
  `the operator credentials do not provide the composed route's credential reference ${apiKeyEnv}`)
  return { provider, model, apiKeyEnv, input: modalities }
}

function anonymizePermissionApplications(applications: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {}
  for (const [appKey, application] of Object.entries(applications)) {
    const sessions = (application as Record<string, unknown> | null)?.sessions
    normalized[appKey] = sessions !== null && typeof sessions === 'object' && !Array.isArray(sessions)
      ? {
          ...(application as Record<string, unknown>),
          sessions: Object.fromEntries(Object.entries(sessions as Record<string, unknown>)
            .map(([sessionId, decision]) => [`session-${sha16(sessionId)}`, decision])),
        }
      : application
  }
  return normalized
}

function permissionStoreSnapshot(dshHome: string): Array<{ name: string; sha256: string; bytes: number; applications: Record<string, unknown> }> {
  const directory = join(dshHome, 'storages')
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter(name => /^cua_permissions_.*\.json$/u.test(name))
    .sort()
    .map(name => {
      const path = join(directory, name)
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>
      const state = parsed?.state ?? parsed
      const applications = state?.applications ?? state?.global?.applications ?? {}
      return {
        name,
        sha256: sha256File(path),
        bytes: statSync(path).size,
        applications: anonymizePermissionApplications(applications),
      }
    })
}

/**
 * Settle the reconnect turn whose Client disconnected mid-Question. The
 * official disconnect aborts the abandoned ask with ASK_ABORTED; after that the
 * model may finish the turn and possibly request a NEW consent Question. Deny
 * any such new Question through the real Question seat until the awaited turn's
 * durable `turn/end` proves the turn (and therefore its consent decisions) is
 * complete; only then is the consent store quiescent for MAC09-11.
 */
async function settleReconnectTurn(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  reconnect: { sessionId: string; message: { index: number; sessionId: string; events: SessionEvent[] } },
  label: string,
): Promise<{ deniedAsks: number; turn: { index: number; events: SessionEvent[] } }> {
  const deadline = Date.now() + TIMEOUTS.consent
  let deniedAsks = 0
  for (;;) {
    const frame = await client.text()
    if (frame.includes('Allow computer use')) {
      await answerQuestion(client, 'deny', `${label} reconnect consent deny ${String(deniedAsks + 1)}`)
      deniedAsks += 1
      continue
    }
    const turn = nextTurnEnd(eventsOf(scene, reconnect.sessionId), reconnect.message)
    if (turn !== undefined) return { deniedAsks, turn }
    if (Date.now() >= deadline) throw new Error(`${label}: reconnect turn did not settle; deniedAsks=${String(deniedAsks)}`)
    await sleep(POLL_INTERVAL_MS)
  }
}

function setCase(report: CuaReport, id: string): void {
  report.activeCase = id
}

function pushRow(report: CuaReport, id: string, status: string, detail: Record<string, unknown>, reason?: string): Record<string, unknown> {
  const row: Record<string, unknown> = { case: id, status, detail }
  if (reason !== undefined) row.reason = reason
  report.rows.push(row)
  report.activeCase = id
  return row
}

function writeReport(report: CuaReport): void {
  const directory = process.env.MACOS_CUA_EVIDENCE_DIR
  if (directory === undefined || directory === '') return
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, `macos-cua-split-${new Date().toISOString().replace(/[:.]/gu, '-')}.json`)
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
}

test('the installed Split macOS Computer Use path proves real TCC, consent, screenshot, input and disable withdrawal', async () => {
  assert(process.platform === 'darwin', 'the macOS CUA Split project requires a real macOS host')
  const scene = await createSplitProcessScene({ cua: true })
  const report: CuaReport = {
    schemaVersion: 1,
    lane: 'macos-cua-split',
    status: 'RUNNING',
    candidate: {
      path: scene.candidate.tarball,
      sha256: scene.candidate.candidateSha256,
      version: scene.candidate.version,
      dshPin: scene.candidate.targetDshVersion,
      laneRevision: gitRevision(),
    },
    rows: [],
  }
  let host: SplitProcessHostHandle | undefined
  let primary: SplitProcessClient | undefined
  let split: SplitProcessClient | undefined
  let resumed: SplitProcessClient | undefined
  let archive: SplitProcessClient | undefined
  let textEdit: { pid: number; started: string; file: string; runToken: string; before: number[] } | undefined
  let primaryError: unknown
  let cleanupErrors: string[] = []
  try {
    const helper = readCuaHelper(scene)
    report.helper = helper
    report.helperAppPath = helper.appPath
    report.composedModel = readComposedModel(scene)
    host = await scene.startHost({ scenario: 'macos-cua' })
    textEdit = await openBlankTextEdit(scene.workDir)
    report.textEdit = { pid: textEdit.pid, file: textEdit.file, runToken: textEdit.runToken }
    const textEditPid = textEdit.pid
    const runToken = textEdit.runToken
    primary = await scene.startClient({ label: 'cua-primary', ...clientDirectories(scene, 'cua-primary'), cols: 120, rows: 40 })
    await waitComposer(primary, 'primary Split Client')
    const dshHome = scene.installation.dshHome

    // MAC09-01: the built-in Computer Use page starts Disabled.
    setCase(report, 'MAC09-01')
    const disabledFrame = await openManageComputerUse(primary, 'MAC09-01 built-in Computer Use')
    await waitFrame(primary, frame => /Computer Use:\s*Disabled/u.test(frame) && frame.includes('Enable Computer Use'), 'MAC09-01 Disabled overview')
    assert(!readCuaComposition(scene).enabled, 'MAC09-01: the official setting is already enabled')
    pushRow(report, 'MAC09-01', 'PASS', { frameDigest: sha16(disabledFrame), official: true, enabled: false, providerReady: false })
    await returnToComposer(primary, 'MAC09-01 close')

    // MAC09-02: negative before enable, then enable through the real settings UI.
    setCase(report, 'MAC09-02')
    assert(!readCuaComposition(scene).enabled, 'MAC09-02: Computer Use was enabled before its negative')
    const negative = await promptAndRequireNoCua(primary, scene, {
      prompt: 'Without using any tools, answer in one short sentence: which tool would you use for macOS computer control?',
      label: 'MAC09-02 non-PTC negative',
    })
    const enabledFrame = await enableComputerUse(primary, 'MAC09-02 enable Computer Use')
    const composition = readCuaComposition(scene)
    assert(composition.enabled, 'MAC09-02: the official enabled setting was not saved')
    await returnToComposer(primary, 'MAC09-02 compose')
    await sendCommand(primary, '/preset default ptc', 'MAC09-02 preset default')
    await newSession(primary, scene, 'MAC09-02 PTC Session')
    await sendCommand(primary, '/preset status', 'MAC09-02 PTC status')
    await waitFrame(primary, frame => frame.includes('preset: ptc'), 'MAC09-02 PTC preset readback')
    const capabilities = await promptAndWaitCua(primary, scene, {
      prompt: "Run exactly this in run_code and show it with inspect: inspect(await tools.cua({ method: 'getCapabilities', params: {} }))",
      label: 'MAC09-02 PTC cua',
      method: 'getCapabilities',
    })
    const capabilitiesResult = await waitCuaResult(scene, capabilities.sessionId, capabilities.dispatch.subCallId,
      'MAC09-02 cua capabilities result', TIMEOUTS.consent)
    assert(capabilitiesResult.result.isError !== true, `MAC09-02: the official cua tool failed: ${dispatchErrorCode(capabilitiesResult.result) ?? 'unknown error'}`)
    await waitTurnEnd(scene, capabilities.sessionId, capabilities.message, 'MAC09-02 PTC turn completed')
    await sendCommand(primary, '/preset default standard', 'MAC09-02 standard preset')
    const standardSession = await newSession(primary, scene, 'MAC09-02 standard Session')
    await sendCommand(primary, '/preset status', 'MAC09-02 standard status')
    const standardPresetFrame = await waitFrame(primary, frame => frame.includes('preset: standard'), 'MAC09-02 standard preset readback')
    const standalone = await promptAndWaitCua(primary, scene, {
      prompt: "Run exactly this in cua_run_code and show it with inspect: inspect(await cua.getCapabilities())",
      label: 'MAC09-02 standalone CUA program',
      method: 'getCapabilities',
    })
    const standaloneResult = await waitCuaResult(scene, standalone.sessionId, standalone.dispatch.subCallId,
      'MAC09-02 standalone capability result', TIMEOUTS.consent)
    assert(standaloneResult.result.isError !== true, 'MAC09-02: standalone CUA capability failed')
    const standaloneEvents = (await waitTurnEnd(scene, standalone.sessionId, standalone.message, 'MAC09-02 standalone turn completed')).events
    assert(standaloneEvents.some(event => event.type === 'tool/call'
      && event.data?.callId === standalone.dispatch.rootCallId && event.data?.name === 'cua_run_code'),
    'MAC09-02: the standard Session dispatch did not belong to cua_run_code')
    await sendCommand(primary, '/preset default ptc', 'MAC09-02 restore PTC default')
    const restoredSession = await newSession(primary, scene, 'MAC09-02 restore PTC Session')
    await sendCommand(primary, '/preset status', 'MAC09-02 restored status')
    const restoredPresetFrame = await waitFrame(primary, frame => frame.includes('preset: ptc'), 'MAC09-02 restored preset readback')
    report.macos02Preset = { standard: sha16(standardPresetFrame), restored: sha16(restoredPresetFrame), restoredSession: sha16(restoredSession) }
    pushRow(report, 'MAC09-02', 'PASS', {
      sessionId: sha16(capabilities.sessionId),
      subCallId: sha16(capabilities.dispatch.subCallId),
      dispatchMethod: dispatchMethod(capabilities.dispatch),
      nonPtcSession: sha16(negative.sessionId),
      nonPtcCuaDispatches: 0,
      standardSession: sha16(standalone.sessionId),
      standardProgram: 'cua_run_code',
      standaloneSubCallId: sha16(standalone.dispatch.subCallId),
      restoredSessionPreset: 'ptc (live /preset status readback)',
      agentPreset: composition.agentPreset,
      enabledFrameDigest: sha16(enabledFrame),
      hostAdmission: { enabledBefore: false, enabledAfter: true, providerReady: true, ptcPositive: 'getCapabilities ok', standalonePositive: 'getCapabilities ok' },
    })

    // MAC09-03: real helper permissions from the official capability result.
    setCase(report, 'MAC09-03')
    const capabilityText = dispatchContentText(capabilitiesResult.result)
    const observedPermissions = parseCapabilityPermissions(capabilityText)
    assert(observedPermissions !== undefined, 'MAC09-03: the official capability result did not carry the macOS permission facts')
    if (!(observedPermissions.accessibility === true && observedPermissions.screenRecording === true)) {
      throw new CuaNotVerifiedError(`MAC09-03: the official helper reports accessibility=${String(observedPermissions.accessibility)} screenRecording=${String(observedPermissions.screenRecording)}; grant both in System Settings to ${helper.appPath} before running this opt-in Split project`)
    }
    pushRow(report, 'MAC09-03', 'PASS', {
      sessionId: sha16(capabilities.sessionId),
      permissions: { accessibility: observedPermissions.accessibility, screenRecording: observedPermissions.screenRecording },
    })

    // MAC09-04/05: consent Allow resumes the exact pending getApp dispatch.
    setCase(report, 'MAC09-04')
    const consentSession = restoredSession
    const consent = await promptAndWaitCua(primary, scene, {
      sessionId: consentSession,
      prompt: `Run exactly this in run_code and show the result with inspect: const app = await tools.cua({ method: 'getApp', params: { selector: '${String(textEditPid)}' } }); const windows = await tools.cua({ method: 'listWindows', params: { appHandle: app.appHandle } }); inspect(windows); Do not click or type.`,
      label: 'MAC09-04 consent request',
      method: 'getApp',
    })
    assert(dispatchParams(consent.dispatch)?.selector === String(textEditPid), 'MAC09-04: the official getApp did not select this run\'s exact TextEdit PID')
    const questionFrame = await waitFrame(primary, frame => frame.includes('Allow computer use'), 'MAC09-04 official consent Question', TIMEOUTS.consent)
    setCase(report, 'MAC09-05')
    await answerQuestion(primary, 'allow', 'MAC09-04 consent answer')
    const consentResult = await waitCuaResult(scene, consent.sessionId, consent.dispatch.subCallId, 'MAC09-04 consent answer resumes dispatch', TIMEOUTS.consent)
    assert(consentResult.result.isError !== true, `MAC09-05: the approved app consent did not resume the dispatch: ${dispatchErrorCode(consentResult.result) ?? 'unknown error'}`)
    pushRow(report, 'MAC09-04', 'PASS', {
      sessionId: sha16(consent.sessionId), subCallId: sha16(consent.dispatch.subCallId),
      questionFrameDigest: sha16(questionFrame), questionApp: TEXTEDIT_BUNDLE, pendingDispatchObserved: true,
    })
    const consentSettlements = cuaResults(eventsOf(scene, consent.sessionId), 0).filter(item => item.subCallId === consent.dispatch.subCallId)
    assert(consentSettlements.length === 1, `MAC09-05: the approved dispatch settled ${String(consentSettlements.length)} times, expected exactly one`)
    pushRow(report, 'MAC09-05', 'PASS', { sessionId: sha16(consent.sessionId), subCallId: sha16(consent.dispatch.subCallId), answers: 1, resultSettled: true })
    await waitTurnEnd(scene, consent.sessionId, consent.message, 'MAC09-05 consent turn completed')

    // MAC09-07: screenshot lands in the Attachment store and paints its identity row.
    setCase(report, 'MAC09-07')
    const screenshot = await promptAndWaitCua(primary, scene, {
      sessionId: consent.sessionId,
      prompt: `Run exactly this in run_code and show it with inspect: const app = await tools.cua({ method: 'getApp', params: { selector: '${String(textEditPid)}' } }); const windows = await tools.cua({ method: 'listWindows', params: { appHandle: app.appHandle } }); const window = windows.find(item => String(item.title ?? '').includes('${runToken}')); if (!window) throw new Error('the controlled TextEdit window was not found'); const shot = await tools.cua({ method: 'screenshot', params: { appHandle: app.appHandle, windowId: window.windowId } }); inspect({ width: shot.width, height: shot.height })`,
      label: 'MAC09-07 screenshot',
      method: 'screenshot',
      timeoutMs: TIMEOUTS.screenshot,
    })
    const shotEvents = eventsOf(scene, screenshot.sessionId)
    const shotDispatches = cuaDispatches(shotEvents, screenshot.afterIndex).filter(dispatch => dispatch.rootCallId === screenshot.dispatch.rootCallId)
    assert(JSON.stringify(shotDispatches.map(dispatchMethod)) === JSON.stringify(['getApp', 'listWindows', 'screenshot']),
      `MAC09-07: the controlled root dispatched an unexpected cua method sequence: ${JSON.stringify(shotDispatches.map(dispatchMethod))}`)
    const shotGetApp = shotDispatches.find(dispatch => dispatchMethod(dispatch) === 'getApp')
    const shotWindows = shotDispatches.find(dispatch => dispatchMethod(dispatch) === 'listWindows')
    const shotDispatch = shotDispatches.find(dispatch => dispatchMethod(dispatch) === 'screenshot')
    assert(shotGetApp !== undefined && dispatchParams(shotGetApp)?.selector === String(textEditPid), 'MAC09-07: the official getApp did not select this run\'s exact TextEdit PID')
    const shotAppResult = cuaResults(shotEvents, 0).find(result => result.subCallId === shotGetApp?.subCallId)
    const shotAppHandle = dispatchJsonContent(shotAppResult)?.appHandle
    assert(typeof shotAppHandle === 'string' && shotAppHandle !== ''
      && dispatchParams(shotWindows)?.appHandle === shotAppHandle && dispatchParams(shotDispatch)?.appHandle === shotAppHandle,
    'MAC09-07: listWindows/screenshot do not use the exact approved getApp handle')
    const shotWindowId = dispatchParams(shotDispatch)?.windowId
    assert(typeof shotWindowId === 'string' && shotWindowId !== '', 'MAC09-07: the official screenshot did not name a concrete window')
    const shotWindowsResult = cuaResults(shotEvents, 0).find(result => result.subCallId === shotWindows?.subCallId)
    const windows = dispatchJsonContent(shotWindowsResult)
    const controlledWindow = Array.isArray(windows)
      ? windows.find(window => window?.windowId === shotWindowId && String(window?.title ?? '').includes(runToken)) : undefined
    assert(controlledWindow !== undefined, 'MAC09-07: the screenshot window is not this run\'s controlled cua-blank document')
    const screenshotResult = await waitCuaResult(scene, screenshot.sessionId, screenshot.dispatch.subCallId, 'MAC09-07 official screenshot result', TIMEOUTS.screenshot)
    assert(screenshotResult.result.isError !== true, `MAC09-07: the official screenshot failed: ${dispatchErrorCode(screenshotResult.result) ?? 'unknown error'}`)
    const refs = [...attachmentRefs(screenshotResult.result)]
    assert(refs.length > 0, 'MAC09-07: the official screenshot result carried no durable attachment reference')
    const ref = refs[0]
    const objectPath = attachmentObjectPath(dshHome, ref)
    assert(existsSync(objectPath), `MAC09-07: the official Host Attachment object is missing: ${ref}`)
    const bytes = readFileSync(objectPath)
    assert(bytes.length > 0, 'MAC09-07: the official Host Attachment object is empty')
    const dimensions = imageDimensions(bytes)
    assert(dimensions !== undefined, 'MAC09-07: the official Host Attachment object is not a supported image')
    await waitTurnEnd(scene, screenshot.sessionId, screenshot.message, 'MAC09-07 screenshot turn completed')
    const imageFrame = await revealScreenshotCard(primary, 'MAC09-07 screenshot result')
    const pixelPair = `${String(dimensions.width)}×${String(dimensions.height)}`
    const rowGeometry = /\[IMAGE\][^\n]*?(\d+×\d+)/u.exec(imageFrame)?.[1]
    assert(rowGeometry === pixelPair, `MAC09-07: the Client image row geometry ${rowGeometry ?? '<none>'} is not the screenshot's stored ${pixelPair}`)
    report.macos07 = { identityRowGeometry: rowGeometry, windowPixelPair: pixelPair, geometryMatchesWindow: rowGeometry === pixelPair, bytes: bytes.length, attachment: sha16(ref) }
    pushRow(report, 'MAC09-07', 'PASS', {
      sessionId: sha16(screenshot.sessionId), subCallId: sha16(screenshot.dispatch.subCallId), attachment: sha16(ref),
      bytes: bytes.length, mediaType: dimensions.mediaType, width: dimensions.width, height: dimensions.height, clientRowDigest: sha16(imageFrame),
    })

    // MAC09-08: ONE bounded TextEdit input observed by the same call.
    setCase(report, 'MAC09-08')
    const controlledProgram = (marker: string): string => `Run exactly this in run_code and DO NOT stop early — every call below must run in this one program: const app = await tools.cua({ method: 'getApp', params: { selector: '${String(textEditPid)}' } }); const windows = await tools.cua({ method: 'listWindows', params: { appHandle: app.appHandle } }); const window = windows.find(item => String(item.title ?? '').includes('${runToken}')); if (!window) throw new Error('the controlled TextEdit window was not found'); await tools.cua({ method: 'show', params: { appHandle: app.appHandle, windowId: window.windowId } }); await tools.cua({ method: 'activate', params: { appHandle: app.appHandle } }); const before = await tools.cua({ method: 'getState', params: { appHandle: app.appHandle } }); if (String(before.focusedWindowId) !== String(window.windowId)) throw new Error('the owned TextEdit window is not the focused window'); await tools.cua({ method: 'typeText', params: { appHandle: app.appHandle, text: '${marker}' } }); const after = await tools.cua({ method: 'getState', params: { appHandle: app.appHandle, windowId: window.windowId } }); inspect(JSON.stringify(after.tree).includes('${marker}') ? 'MARKER_PRESENT' : 'MARKER_MISSING')`
    const marker = `CUA-MARKER-${randomUUID().slice(0, 8).toUpperCase()}`
    const input = await promptAndWaitCua(primary, scene, {
      sessionId: consent.sessionId, prompt: controlledProgram(marker), label: 'MAC09-08 controlled input', method: 'typeText',
    })
    await waitTurnEnd(scene, input.sessionId, input.message, 'MAC09-08 controlled turn completed')
    const eventLog = eventsOf(scene, input.sessionId)
    const turnDispatches = cuaDispatches(eventLog, input.afterIndex)
    const trace = turnDispatches.filter(dispatch => dispatch.rootCallId === input.dispatch.rootCallId)
    const {
      inputSequence, segmentStarts, attemptMethods, getAppDispatch, listWindowsDispatch, showDispatch, activateDispatch,
      typeDispatch, attemptStateDispatch, previews, observationJson,
    } = await auditControlledTrace({
      trace, turnDispatches, rootCallId: input.dispatch.rootCallId, textEditPid, runToken, marker,
      resolveJson: (dispatch: Record<string, any>) => dispatchJsonContent(cuaResults(eventLog, 0).find(item => item.subCallId === dispatch.subCallId)),
      resolveTypeTextResult: async (dispatch: Record<string, any>) => await waitCuaResult(scene, input.sessionId, dispatch.subCallId, 'MAC09-08 final typeText result', TIMEOUTS.turn),
    })
    const typeParams = dispatchParams(typeDispatch)
    assert(getAppDispatch !== undefined && listWindowsDispatch !== undefined && showDispatch !== undefined && activateDispatch !== undefined
      && typeDispatch !== undefined && attemptStateDispatch !== undefined && typeParams !== undefined,
    'MAC09-08: the audited trace is missing a required dispatch')
    pushRow(report, 'MAC09-08', 'PASS', {
      sessionId: sha16(input.sessionId), rootCallId: sha16(input.dispatch.rootCallId), method: 'typeText',
      sequence: attemptMethods, rootSequence: inputSequence, attemptSegments: segmentStarts.length, previewReads: previews,
      typeSubCallId: sha16(typeDispatch.subCallId), windowPreSteps: true, markerDigest: sha16(marker), attempts: 1,
      windowId: typeParams.windowId, appBound: true, observedInAccessibilityTree: String(observationJson?.tree ?? '').includes(marker),
      turnTypeTexts: 1, foreignRootSideEffects: 0, focusedWindowId: observationJson?.focusedWindowId,
    })

    // MAC09-09/06: a new Session asks its own consent; Deny fails closed.
    setCase(report, 'MAC09-09')
    await newSession(primary, scene, 'MAC09-09 new Session B')
    const deniedSession = await promptAndWaitCua(primary, scene, {
      prompt: `Run exactly this in run_code and show the handle with inspect: const app = await tools.cua({ method: 'getApp', params: { selector: '${String(textEditPid)}' } }); inspect(app.appHandle)`,
      label: 'MAC09-09 Session B consent', method: 'getApp',
    })
    const deniedQuestion = await waitFrame(primary, frame => frame.includes('Allow computer use'), 'MAC09-09 Session B independent Question', TIMEOUTS.consent)
    setCase(report, 'MAC09-06')
    await answerQuestion(primary, 'deny', 'MAC09-09 deny')
    const deniedResult = await waitCuaResult(scene, deniedSession.sessionId, deniedSession.dispatch.subCallId, 'MAC09-09 denied dispatch settles', TIMEOUTS.consent)
    assert(deniedResult.result.isError === true, 'MAC09-06: the denied application consent did not fail the dispatch')
    assert(dispatchErrorCode(deniedResult.result) === 'APP_ACCESS_DENIED',
      `MAC09-06: the denied dispatch did not carry APP_ACCESS_DENIED: ${dispatchErrorCode(deniedResult.result) ?? 'unknown'} :: ${dispatchContentText(deniedResult.result).slice(0, 400)}`)
    const afterDeny = cuaResults(eventsOf(scene, deniedSession.sessionId), 0)
      .filter(item => item.rootCallId === deniedSession.dispatch.rootCallId)
      .filter(item => ['typeText', 'click', 'pressKey', 'paste'].includes(String(dispatchMethod(item))))
    assert(afterDeny.length === 0, 'MAC09-06: a denied application still dispatched input')
    pushRow(report, 'MAC09-06', 'PASS', { sessionId: sha16(deniedSession.sessionId), subCallId: sha16(deniedSession.dispatch.subCallId), code: 'APP_ACCESS_DENIED', inputDispatches: 0 })
    pushRow(report, 'MAC09-09', 'PASS', {
      sessionA: sha16(consent.sessionId), sessionB: sha16(deniedSession.sessionId),
      independentQuestionDigest: sha16(deniedQuestion), sessionBDecision: 'deny',
    })
    await waitTurnEnd(scene, deniedSession.sessionId, deniedSession.message, 'MAC09-06 deny turn completed')
    report.primarySessions = { primary: sha16(consent.sessionId), denied: sha16(deniedSession.sessionId), standard: sha16(negative.sessionId) }
    report.archive = { sessionId: sha16(consent.sessionId), width: dimensions.width, height: dimensions.height }
    await primary.exitGracefully()
    await primary.close()
    primary = undefined

    // MAC09-10: fresh Split Client; its own consent; disconnect mid-Question;
    // resume the same Session without stale Question or late answer.
    setCase(report, 'MAC09-10')
    split = await scene.startClient({ label: 'cua-split', ...clientDirectories(scene, 'cua-split'), cols: 120, rows: 40 })
    await waitComposer(split, 'Split Client')
    const splitCapabilities = await promptAndWaitCua(split, scene, {
      prompt: "Run exactly this in run_code and show it with inspect: inspect(await tools.cua({ method: 'getCapabilities', params: {} }))",
      label: 'MAC09-10 Split cua capability', method: 'getCapabilities',
    })
    const splitCapabilitiesResult = await waitCuaResult(scene, splitCapabilities.sessionId, splitCapabilities.dispatch.subCallId, 'Split cua capability result', TIMEOUTS.consent)
    assert(splitCapabilitiesResult.result.isError !== true, `Split cua capability failed: ${dispatchErrorCode(splitCapabilitiesResult.result) ?? 'unknown error'}`)
    await waitTurnEnd(scene, splitCapabilities.sessionId, splitCapabilities.message, 'Split capability turn completed')
    const splitScreenshot = await promptAndWaitCua(split, scene, {
      sessionId: splitCapabilities.sessionId,
      prompt: `Run exactly this in run_code and show it with inspect: const app = await tools.cua({ method: 'getApp', params: { selector: '${String(textEditPid)}' } }); const windows = await tools.cua({ method: 'listWindows', params: { appHandle: app.appHandle } }); const window = windows.find(item => String(item.title ?? '').includes('${runToken}')); if (!window) throw new Error('the controlled TextEdit window was not found'); const shot = await tools.cua({ method: 'screenshot', params: { appHandle: app.appHandle, windowId: window.windowId } }); inspect({ width: shot.width, height: shot.height })`,
      label: 'MAC09-10 Split screenshot selection', method: 'getApp', timeoutMs: TIMEOUTS.turn,
    })
    const splitQuestion = await waitFrame(split, frame => frame.includes('Allow computer use'), 'Split Client consent Question', TIMEOUTS.consent)
    await answerQuestion(split, 'allow', 'Split consent answer')
    const splitConsentResult = await waitCuaResult(scene, splitScreenshot.sessionId, splitScreenshot.dispatch.subCallId, 'Split consent result', TIMEOUTS.consent)
    assert(splitConsentResult.result.isError !== true, `Split consent failed: ${dispatchErrorCode(splitConsentResult.result) ?? 'unknown error'} :: ${dispatchContentText(splitConsentResult.result).slice(0, 400)}`)
    assert(dispatchParams(splitScreenshot.dispatch)?.selector === String(textEditPid), 'Split MAC09-10: official getApp did not select this run\'s TextEdit PID')
    const splitShot = await waitFor(() => cuaDispatches(eventsOf(scene, splitScreenshot.sessionId), splitScreenshot.afterIndex)
      .filter(dispatch => dispatch.rootCallId === splitScreenshot.dispatch.rootCallId)
      .find(candidate => dispatchMethod(candidate) === 'screenshot'), 'Split official screenshot dispatch', TIMEOUTS.screenshot)
    const splitShotResult = await waitCuaResult(scene, splitScreenshot.sessionId, splitShot.subCallId, 'Split screenshot result', TIMEOUTS.screenshot)
    assert(splitShotResult.result.isError !== true, `Split screenshot failed: ${dispatchErrorCode(splitShotResult.result) ?? 'unknown error'}`)
    const splitEvents = eventsOf(scene, splitScreenshot.sessionId)
    const splitDispatches = cuaDispatches(splitEvents, splitScreenshot.afterIndex).filter(dispatch => dispatch.rootCallId === splitScreenshot.dispatch.rootCallId)
    assert(JSON.stringify(splitDispatches.map(dispatchMethod)) === JSON.stringify(['getApp', 'listWindows', 'screenshot']), 'Split MAC09-10: controlled root dispatched an unexpected cua method sequence')
    const splitGetApp = splitDispatches.find(dispatch => dispatchMethod(dispatch) === 'getApp')
    const splitWindowsDispatch = splitDispatches.find(dispatch => dispatchMethod(dispatch) === 'listWindows')
    const splitAppHandle = dispatchJsonContent(cuaResults(splitEvents, 0).find(result => result.subCallId === splitGetApp?.subCallId))?.appHandle
    assert(typeof splitAppHandle === 'string' && splitAppHandle !== ''
      && dispatchParams(splitShot)?.appHandle === splitAppHandle && dispatchParams(splitWindowsDispatch)?.appHandle === splitAppHandle,
    'Split MAC09-10: listWindows/screenshot do not use the approved getApp handle')
    const splitWindowId = dispatchParams(splitShot)?.windowId
    const splitWindows = dispatchJsonContent(cuaResults(splitEvents, 0).find(result => result.subCallId === splitWindowsDispatch?.subCallId))
    assert(typeof splitWindowId === 'string' && splitWindowId !== '' && Array.isArray(splitWindows)
      && splitWindows.some(window => window?.windowId === splitWindowId && String(window?.title ?? '').includes(runToken)),
    'Split MAC09-10: the screenshot window is not this run\'s controlled cua-blank document')
    const splitRefs = [...attachmentRefs(splitShotResult.result)]
    assert(splitRefs.length > 0, 'Split screenshot carried no durable attachment reference')
    const splitObjectPath = attachmentObjectPath(dshHome, splitRefs[0])
    assert(existsSync(splitObjectPath), 'Split screenshot attachment object is missing')
    const splitDimensions = imageDimensions(readFileSync(splitObjectPath))
    assert(splitDimensions !== undefined, 'Split screenshot attachment is not a supported image')
    await waitTurnEnd(scene, splitScreenshot.sessionId, splitScreenshot.message, 'Split screenshot turn completed')
    const splitImageFrame = await revealScreenshotCard(split, 'Split screenshot card')
    const splitGeometry = /\[IMAGE\][^\n]*?(\d+×\d+)/u.exec(splitImageFrame)?.[1]
    assert(splitGeometry === `${String(splitDimensions.width)}×${String(splitDimensions.height)}`, 'Split Client image row does not name the admitted screenshot dimensions')
    await newSession(split, scene, 'MAC09-10 new Session')
    const reconnect = await promptAndWaitCua(split, scene, {
      prompt: `Run exactly this in run_code and show the handle with inspect: const app = await tools.cua({ method: 'getApp', params: { selector: '${String(textEditPid)}' } }); inspect(app.appHandle)`,
      label: 'MAC09-10 pending consent', method: 'getApp',
    })
    await waitFrame(split, frame => frame.includes('Allow computer use'), 'MAC09-10 pending consent Question', TIMEOUTS.consent)
    await split.signal('SIGTERM')
    await split.waitForExit(120_000)
    await split.close()
    split = undefined
    resumed = await scene.startClient({ label: 'cua-split-resume', ...clientDirectories(scene, 'cua-split-resume'), sessionId: reconnect.sessionId, cols: 120, rows: 40 })
    await waitPaintedClient(resumed, 'MAC09-10 resumed Client', reconnect.sessionId)
    await waitComposer(resumed, 'MAC09-10 resumed Client')
    let disconnectSettles: Record<string, any>[] = []
    try {
      disconnectSettles = await waitFor(() => {
        const results = cuaResults(eventsOf(scene, reconnect.sessionId), 0).filter(item => item.subCallId === reconnect.dispatch.subCallId)
        const classified = classifyDisconnectSettlements(results)
        return classified.aborts.length > 0 ? classified.aborts : undefined
      }, 'MAC09-10 the official disconnect terminal (ASK_ABORTED) for the dead dispatch', TIMEOUTS.consent)
    } catch {
      const results = cuaResults(eventsOf(scene, reconnect.sessionId), 0).filter(item => item.subCallId === reconnect.dispatch.subCallId)
      const classified = classifyDisconnectSettlements(results)
      const observed = classified.late.concat(classified.aborts)
      throw new CuaNotVerifiedError(`MAC09-10: the abandoned consent ask has no authoritative terminal outcome — ${observed.length === 0 ? 'the dead Client\'s dispatch never settled at all' : `it settled ${JSON.stringify(observed.map(item => item.error?.code ?? dispatchErrorCode(item) ?? 'no-code'))}`}; "no late answer" does not prove the old ask retired`)
    }
    const lateAnswers = classifyDisconnectSettlements(cuaResults(eventsOf(scene, reconnect.sessionId), 0).filter(item => item.subCallId === reconnect.dispatch.subCallId)).late
    assert(lateAnswers.length === 0, 'MAC09-10: the dead Client\'s dispatch settled by something other than the official disconnect abort')
    const staleFrame = await waitFrame(resumed, frame => !frame.includes('Allow computer use'),
      'MAC09-10 resumed Client paints no stale consent Question', 30_000)
    assert(!staleFrame.includes('Allow computer use'), 'MAC09-10: the resumed Client repainted a stale consent Question from the dead Client')
    pushRow(report, 'MAC09-10', 'PASS', {
      sessionId: sha16(reconnect.sessionId), disconnectAbort: disconnectSettles.length > 0, lateAnswerSettles: 0,
      subCallId: sha16(reconnect.dispatch.subCallId), staleQuestionPainted: false, lateDispatchResults: 0,
      splitScreenshot: sha16(splitRefs[0]), splitImageWidth: splitDimensions.width, splitImageHeight: splitDimensions.height,
      splitConsentQuestionDigest: sha16(splitQuestion),
    })

    // MAC09-11: disable Computer Use through the real Plugin Manager; tool is
    // withdrawn; durable consent decisions and OS TCC stay untouched; archived
    // Session still paints its screenshot.
    setCase(report, 'MAC09-11')
    const settledReconnect = await settleReconnectTurn(scene, resumed, reconnect, 'MAC09-11')
    report.macos11Quiesce = { deniedAsks: settledReconnect.deniedAsks }
    const storageBefore = permissionStoreSnapshot(dshHome)
    assert(storageBefore.some(entry => Object.keys(entry.applications).length > 0), 'MAC09-11: the durable CUA consent store carries no application decision to protect (positive control)')
    await disableComputerUse(resumed, 'MAC09-11 disable Computer Use')
    assert(!readCuaComposition(scene).enabled, 'MAC09-11: the official Off setting was not persisted')
    await returnToComposer(resumed, 'MAC09-11 composer')
    await newSession(resumed, scene, 'MAC09-11 new Session')
    await promptAndRequireNoCua(resumed, scene, {
      prompt: 'Without using any tools, answer in one short sentence: can you control macOS applications right now?',
      label: 'MAC09-11 disabled cua negative',
    })
    const storageAfter = permissionStoreSnapshot(dshHome)
    const decisionsOf = (entries: ReturnType<typeof permissionStoreSnapshot>): Array<{ name: string; applications: Record<string, unknown> }> =>
      entries.map(entry => ({ name: entry.name, applications: entry.applications }))
    assert(JSON.stringify(decisionsOf(storageBefore)) === JSON.stringify(decisionsOf(storageAfter)), 'MAC09-11: disabling Computer Use mutated the durable application consent decisions')
    report.permissionStorage = {
      before: storageBefore.map(({ name, sha256, bytes }) => ({ name, sha256, bytes })),
      after: storageAfter.map(({ name, sha256, bytes }) => ({ name, sha256, bytes })),
      decisionsBefore: decisionsOf(storageBefore), decisionsAfter: decisionsOf(storageAfter),
      byteDrift: storageBefore.map(entry => entry.sha256).join(',') !== storageAfter.map(entry => entry.sha256).join(','),
    }
    assert(typeof observedPermissions.accessibility === 'boolean' && typeof observedPermissions.screenRecording === 'boolean',
      'MAC09-11: no observed OS permission facts to preserve')
    archive = await scene.startClient({ label: 'cua-archive', ...clientDirectories(scene, 'cua-archive'), sessionId: consent.sessionId, cols: 120, rows: 40 })
    await waitPaintedClient(archive, 'MAC09-11 archive Client', consent.sessionId)
    await waitComposer(archive, 'MAC09-11 archive Client')
    const archiveFrame = await revealScreenshotCard(archive, 'MAC09-11 archived screenshot card')
    assert(archiveFrame.includes('[IMAGE]')
      && archiveFrame.includes(`${String(dimensions.width)}×${String(dimensions.height)}`),
    'MAC09-11: the archived Session image row is not viewable after disabling Computer Use')
    await archive.exitGracefully()
    await archive.close()
    archive = undefined
    await resumed.exitGracefully()
    await resumed.close()
    resumed = undefined
    await scene.stopHost(host)
    host = undefined
    pushRow(report, 'MAC09-11', 'PASS', {
      sessionId: sha16(consent.sessionId), archiveWidth: dimensions.width, archiveHeight: dimensions.height,
      disabledComposition: true, negativeSessionNoCua: true,
      consentDecisionsPreserved: report.permissionStorage.byteDrift === false,
      permissions: { accessibility: observedPermissions.accessibility, screenRecording: observedPermissions.screenRecording },
      archiveImageRow: true,
    })
    await scene.report('macos-cua-pass', { rows: report.rows.length })
  } catch (error) {
    primaryError = error
    const notVerified = error instanceof CuaNotVerifiedError
    report.status = notVerified ? 'NOT_VERIFIED' : 'FAIL'
    report.error = error instanceof Error ? error.message : String(error)
    if (report.activeCase !== undefined && !report.rows.some(row => row.case === report.activeCase)) {
      pushRow(report, report.activeCase, notVerified ? 'NOT_VERIFIED' : 'FAIL', { evidence: 'aborted' }, report.error)
    }
    throw error
  } finally {
    for (const [label, client] of [
      ['archive', archive],
      ['resumed', resumed],
      ['split', split],
      ['primary', primary],
    ] as const) {
      if (client === undefined || client.closed) continue
      try {
        const state = await client.state().catch(() => undefined)
        if (state?.exited) {
          await client.close()
          continue
        }
        let frame = await client.text().catch(() => '')
        for (let step = 0; step < 14 && !isComposer(frame); step += 1) {
          const before = frame
          await client.press('Escape')
          try {
            frame = await waitFrame(client, next => isComposer(next) || next !== before, `${label}: cleanup Escape transition`, 10_000)
          } catch {
            break
          }
        }
        await client.exitGracefully()
      } catch (firstError) {
        try {
          const state = await client.state().catch(() => undefined)
          if (state?.exited !== true) {
            await client.signal('SIGTERM')
            await client.waitForExit(60_000)
          }
          await client.close()
        } catch (secondError) {
          cleanupErrors.push(`${label}: ${secondError instanceof Error ? secondError.message : String(secondError)} (initial close: ${firstError instanceof Error ? firstError.message : String(firstError)})`)
        }
      }
    }
    cleanupErrors.push(...await stopBlankTextEdit(textEdit))
    try {
      await scene.dispose()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError instanceof Error ? cleanupError.message : String(cleanupError))
    }
    if (cleanupErrors.length > 0) {
      report.cleanup = 'FAILED'
      report.status = 'FAIL'
      if (report.error === undefined) report.error = cleanupErrors.join('; ')
      pushRow(report, 'MAC09-12', 'FAIL', { cleanup: 'FAILED' }, cleanupErrors.join('; '))
    } else {
      report.cleanup = 'QUIESCED'
      pushRow(report, 'MAC09-12', 'PASS', { cleanup: 'QUIESCED', ownedProcessesReclaimed: true })
    }
    for (const id of REQUIRED_CASES) {
      if (!report.rows.some(row => row.case === id)) pushRow(report, id, 'NOT_VERIFIED', { evidence: 'not reached' }, 'not reached because an earlier case stopped the scene')
    }
    report.rows.sort((left, right) => REQUIRED_CASES.indexOf(left.case as typeof REQUIRED_CASES[number]) - REQUIRED_CASES.indexOf(right.case as typeof REQUIRED_CASES[number]))
    if (cleanupErrors.length === 0 && report.rows.every(row => row.status === 'PASS')) {
      report.status = 'PASS'
    } else if (report.status !== 'FAIL' && cleanupErrors.length === 0
      && report.rows.every(row => row.status === 'PASS' || row.status === 'NOT_VERIFIED')) {
      report.status = 'NOT_VERIFIED'
    } else if (report.status !== 'NOT_VERIFIED' || cleanupErrors.length > 0) {
      report.status = 'FAIL'
    }
    writeReport(report)
    if (cleanupErrors.length > 0) {
      const cleanupFailure = new Error(`macOS CUA Scene cleanup failed: ${cleanupErrors.join(' | ')}`)
      if (primaryError !== undefined) throw new AggregateError([primaryError, cleanupFailure], 'macOS CUA failed and cleanup also failed')
      throw cleanupFailure
    }
  }
})

async function waitPaintedClient(client: SplitProcessClient, label: string, sessionId: string): Promise<void> {
  await waitFrame(client, frame => frame.includes('❯') || frame.includes('type a message'), `${label}: composer painted`)
  const record = await client.waitForSurfaceStatus(status => status.sessionOpen === true
    && status.openSessionId === sessionId && status.surfaceMounted === true && status.transport === 'connected',
  `${label}: exact Session surface`)
  assert(record.openSessionId === sessionId, `${label}: surface did not open ${sessionId}`)
}
