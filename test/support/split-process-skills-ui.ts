/**
 * The real keyboard journey and same-Client synchronisation primitives shared
 * by the two migrated Skills business files.
 *
 * Every operation drives the mounted surface through real `type`/`press` input;
 * no helper submits a Skill or a command, injects a catalog event or reads the
 * application registry directly. The Host filesystem is the only change sink.
 *
 * @module split-process-skills-ui
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { readOfficialClientRecords } from './split-process-client.ts'
import {
  composerDraft,
  matchesKnownDraft,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from './split-process-fixture.ts'

export { composerDraft } from './split-process-fixture.ts'

/** A body marker that must never reach catalog metadata or the painted frame. */
export const SKILL_BODY_SENTINEL = 'SKILL_BODY_NOT_CATALOG_METADATA'

/** One fresh official Client record after an explicit cut. */
export function clientRecordsAfter(
  client: SplitProcessClient,
  afterIndex: number,
): Record<string, any>[] {
  return readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true })
    .slice(afterIndex)
}

/** Wait for one fresh official Client record after an explicit cut. */
export async function waitForClientRecordAfter(
  client: SplitProcessClient,
  afterIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = clientRecordsAfter(client, afterIndex).find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no fresh official record after ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
}

/** Write one real project Skill (`<root>/.agents/skills/<name>/SKILL.md`). */
export function writeSkill(root: string, name: string, description: string): void {
  const dir = join(root, '.agents', 'skills', name)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'SKILL.md'), [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    '',
    `# ${SKILL_BODY_SENTINEL}`,
    '',
  ].join('\n'), { mode: 0o600 })
}

/** Delete one real project Skill directory (never the whole project). */
export function deleteSkill(root: string, name: string): void {
  rmSync(join(root, '.agents', 'skills', name), { recursive: true, force: true })
}

/** Create one real Git project root (the official project-skill discovery input). */
export function makeProjectRoot(root: string): string {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore' })
  return root
}

/** One active completion candidate as the list painted it. */
export interface CompletionCandidate {
  readonly label: string
  readonly description: string
}

/**
 * The active completion rows below the proven composer seat.
 *
 * The SelectList paints its rows after the editor's bottom rule; a transcript
 * prompt, the connection chrome and an inactive historical list are never part
 * of this region. Rows are parsed as exact `label` + `description` identities.
 */
export function completionCandidates(frame: string): CompletionCandidate[] {
  const lines = frame.split('\n')
  const marker = lines.findLastIndex(line => line.includes('❯'))
  if (marker < 0) return []
  const rules: number[] = []
  lines.forEach((line, index) => { if (/^─+$/u.test(line.trim())) rules.push(index) })
  const bottom = rules.find(index => index > marker)
  if (bottom === undefined) return []
  const candidates: CompletionCandidate[] = []
  for (const raw of lines.slice(bottom + 1)) {
    if (/^─+$/u.test(raw.trim())) break
    const text = raw
      .replace(/^[│|]\s?/u, '')
      .replace(/\s*[│|]\s*$/u, '')
      .trimEnd()
    if (text.trim() === '') continue
    if (!/^( {2}|→ )/u.test(text)) break
    const match = /^\s*(?:→\s+)?(\S+)\s{2,}(.+)$/u.exec(text)
    if (match === null) continue
    const label = match[1]!
    const rendered = match[2]!.trim()
    // The row's skill description is prefixed with the command-shape chrome;
    // a normal skill carries `[skill]`, a revalidating transition carries its
    // own `[skill: revalidating]` tag. Strip only the chrome, never the tag.
    const withoutArgs = /^<args> — (.*)$/u.exec(rendered)?.[1] ?? rendered
    const skill = /^\[skill\] (.*)$/u.exec(withoutArgs)
    const description = skill === null ? withoutArgs : skill[1]!
    if (label !== '' && description !== '') candidates.push({ label, description })
  }
  return candidates
}

/** Wait for the composer to hold exactly the expected draft (empty accepts the placeholder). */
export async function waitForComposerDraft(
  client: SplitProcessClient,
  expected: string,
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    if (draft === expected) return
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: composer did not hold ${JSON.stringify(expected)} (saw ${JSON.stringify(draft)})`)
    }
    await sleep(25)
  }
}

/** Wait for one painted-frame predicate with a bounded deadline. */
export async function waitForFrame(
  client: Pick<SplitProcessClient, 'text'>,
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

/** Wait for the sessionless Welcome's confirmed `Host directory:` row. */
export async function waitForConfirmedDirectory(
  client: SplitProcessClient,
  canonicalPath: string,
  label: string,
  timeoutMs = 120_000,
): Promise<string> {
  const flatPath = canonicalPath.replace(/\s+/gu, '')
  return await waitForFrame(client, frame => {
    const rows = frame.split('\n')
    const labelRow = rows.find(row => row.includes('Host directory:'))
    if (labelRow === undefined) return false
    const factsStart = labelRow.indexOf('Host directory:')
    const flat = rows
      .map(row => (row.length > factsStart ? row.slice(factsStart) : ''))
      .join('')
      .replace(/[\u2502\u256d\u256e\u2570\u256f\u2500]/gu, '')
      .replace(/\s+/gu, '')
    return !flat.includes('CheckingHostdirectory:')
      && !flat.includes('Hostdirectoryunavailable:')
      && flat.includes(flatPath)
  }, label, timeoutMs)
}

/** Fresh setup uses the actual first-prompt activation rather than racing /new. */
export async function submitFirstPrompt(
  scene: SplitProcessScene,
  client: SplitProcessClient,
  cwd: string,
  prompt: string,
  label: string,
): Promise<string> {
  assert.equal(client.ready.sessionOpen, false, `${label}: starts sessionless`)
  await waitForConfirmedDirectory(client, realpathSync(cwd), `${label}: confirmed Workspace`)
  const before = new Set(await scene.sessionIds())
  await client.submit(prompt)
  const sessionId = await scene.waitForNewSessionId(before, `${label}: first-prompt Session`)
  await client.waitForSurfaceStatus(record => record.sessionOpen === true
    && record.openSessionId === sessionId && record.transport === 'connected'
    && record.surfaceMounted === true, `${label}: committed Session`)
  await scene.waitForHostSessionHeader(sessionId, `${label}: Session header`)
  const authored = await scene.waitForSessionEvent(sessionId, 0,
    event => event.type === 'user/message' && event.data?.source?.kind === 'user',
    `${label}: exact authored occurrence`)
  assert.equal(authored.data?.content?.map((part: Record<string, any>) => part?.type === 'text' ? part.text : '').join(''),
    prompt, `${label}: complete authored text at the Host`)
  return sessionId
}

/** Clear ONE caller-known single-line test draft. The caller passes the exact
 *  text it owns; the helper never infers a draft from the visible frame. Not
 *  for the query-change path (see `replaceKnownDraft`). */
export async function clearComposer(
  client: SplitProcessClient,
  expected: string,
  options: { busy?: boolean; label: string },
): Promise<void> {
  const seat = await client.clearComposerDraft(expected)
  if (seat.ok) return
  const failedFrame = await client.text().catch(() => '')
  throw new Error(`${options.label}: the caller-known draft did not clear (${seat.reason}); frame=${JSON.stringify(failedFrame.slice(-2000))}`)
}

/** Replace one owned single-line test query with the next exact target:
 *  End → exact admitted-length Backspace once → positive old-draft change →
 *  type target once → exact target draft in a fresh frame. No marker, no
 *  Ctrl+U, no unknown Esc. */
export async function replaceKnownDraft(
  client: Pick<SplitProcessClient, 'type' | 'press' | 'text'>,
  from: string,
  to: string,
  label: string,
): Promise<void> {
  const before = await client.text().catch(() => '')
  if (!matchesKnownDraft(composerDraft(before), from)) {
    throw new Error(`${label}: the visible draft is not the owned query ${JSON.stringify(from)}`)
  }
  await client.press('End')
  await client.press(...Array.from({ length: Array.from(from).length }, () => 'Backspace'))
  // A deleted known draft must become empty or visibly change to a DIFFERENT
  // draft. An ambiguous/unreadable frame is never accepted as "changed"; the
  // caller must wait for a positive result before typing the next target.
  await waitForFrame(client, frame => {
    const draft = composerDraft(frame)
    return draft === '' || (draft !== undefined && !matchesKnownDraft(draft, from))
  }, `${label}: old draft changed`, 60_000)
  await client.type(to)
  await waitForFrame(client, frame => frame !== before && matchesKnownDraft(composerDraft(frame), to),
    `${label}: target draft`, 60_000)
}

/** Put one known single-line command/prompt into the composer and submit it
 *  once with the real Enter gesture. `from` is the caller-known current draft
 *  (default empty). No draft is inferred from the visible frame. */
export async function submitLine(
  client: Pick<SplitProcessClient, 'type' | 'press' | 'text'>,
  text: string,
  label: string,
  from = '',
): Promise<void> {
  if (from !== '') {
    await replaceKnownDraft(client, from, text, `${label} typed`)
  } else {
    await client.type(text)
    await waitForFrame(client, f => matchesKnownDraft(composerDraft(f), text), `${label} typed`, 60_000)
  }
  await client.press('Enter')
}

/** Open the real `/sessions` Workspace tree and its root `Add directory` row.
 *  `from` is the caller-known current draft (default: caller-known empty). */
export async function openWorkspaceTree(client: SplitProcessClient, label: string, from = ''): Promise<void> {
  await submitLine(client, '/sessions', `${label} /sessions`, from)
  await waitForFrame(client, frame => frame.includes('Sessions ·') && frame.includes('Add directory'),
    `${label} Workspace tree`, 120_000)
}

/**
 * Add one real Host HOME child directory through the inline editor.
 *
 * @param name - the fixed Host HOME-relative basename whose official candidate
 *   row and Verify are driven by real keys.
 */
export async function addHostDirectory(client: SplitProcessClient, name: string, label: string): Promise<void> {
  await client.press('Home')
  await waitForFrame(client, frame => frame.split('\n')
    .some(row => row.includes('>') && row.includes('Add directory')),
  `${label} selected Add directory row`, 60_000)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Host directory:'),
    `${label} inline Host editor`, 60_000)
  await client.type(name)
  await waitForFrame(client, frame => frame.includes(`> ${name}/`),
    `${label} official Host candidate`, 60_000)
  await client.press('Tab')
  await waitForFrame(client, frame => frame.includes(`${name}/`),
    `${label} accepted Host path`, 60_000)
  await client.press('Enter')
  await waitForFrame(client, frame => frame.includes('Directory added:'),
    `${label} registered directory fact`, 120_000)
}

/** Close the Workspace tree back to the surface through the real Esc ladder. */
export async function closeWorkspaceTree(client: SplitProcessClient, label: string): Promise<void> {
  await client.press('Escape')
  await waitForFrame(client, frame => !frame.includes('Sessions ·'), `${label} Workspace closed`, 60_000)
}

/**
 * Drive one real completion query and observe the painted candidates.
 *
 * The query is typed into a proven empty composer and never submitted. When a
 * refresh closes or replaces the list, the known draft is cleared with exactly
 * as many edits as it holds (no blind fixed count) and re-typed; a Busy query
 * never sends Esc. A positive visible anchor in the SAME active query is
 * required, so an empty or unpainted frame can never satisfy an absence-only
 * expectation.
 */
export async function waitForPaintedSkills(
  client: SplitProcessClient,
  query: string,
  spec: { visible: readonly string[]; absent?: readonly string[] },
  label: string,
  options: { timeoutMs?: number; busy?: boolean; from?: string } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 120_000
  const from = options.from ?? ''
  const absent = spec.absent ?? []
  const started = Date.now()
  // ONE caller-known edit before passive observation. A later differing paint
  // is never authorization to type or replace again.
  if (from !== query) {
    if (from === '') {
      await client.type(query)
      await waitForFrame(client, f => matchesKnownDraft(composerDraft(f), query), `${label}: query typed`, 60_000)
    } else {
      await replaceKnownDraft(client, from, query, `${label}: query`)
    }
  }
  let frame = ''
  for (;;) {
    frame = await client.text()
    const draft = composerDraft(frame)
    const candidates = completionCandidates(frame)
    const has = (needle: string): boolean =>
      candidates.some(candidate => candidate.label === needle || candidate.description === needle)
    const matched = matchesKnownDraft(draft, query)
      && spec.visible.every(has)
      && absent.every(needle => !has(needle))
      && !frame.includes(SKILL_BODY_SENTINEL)
    if (matched) return frame
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: the completion never reached the expected state (visible=${JSON.stringify(spec.visible)}, absent=${JSON.stringify(absent)}, draft=${JSON.stringify(draft)}, rows=${JSON.stringify(candidates)})\n${frame.slice(-4000)}`)
    }
    await sleep(25)
  }
}

/** The Supervisor-owned fault control root of one `skills-catalog` Host. */
export function skillObservationDir(host: SplitProcessHostHandle): string {
  if (host.workloadRoot === null || host.workloadRoot === undefined || host.workloadRoot === '') {
    throw new Error('the skills-catalog Host has no registered workload root')
  }
  return join(host.workloadRoot, 'skill-observation')
}

export interface SkillFaultRead {
  readonly phase: 'start' | 'end'
  readonly incomplete: boolean
  readonly held: boolean
  readonly cwd: string | undefined
  readonly seq: number | undefined
  readonly time: number
  readonly aborted?: boolean
}

/** Read every COMPLETE provider observation record. */
export function readSkillFaultReads(faultDir: string): SkillFaultRead[] {
  const path = join(faultDir, 'fault-reads.jsonl')
  if (!existsSync(path)) return []
  const raw = readFileSync(path, 'utf8')
  if (raw === '') return []
  const lines = raw.split('\n')
  // A line without its terminating newline is a torn append while polling; it
  // is not a complete observation. A malformed COMPLETE line is never skipped:
  // it is exactly the proof these tests consume.
  if (lines.at(-1) !== '') lines.pop()
  if (lines.at(-1) === '') lines.pop()
  return lines.filter(line => line !== '').map(line => {
    let parsed: Record<string, any>
    try {
      parsed = JSON.parse(line) as Record<string, any>
    } catch {
      throw new Error(`the skill provider observation log carried a malformed complete line: ${JSON.stringify(line)}`)
    }
    return {
      phase: parsed.phase === 'end' ? 'end' : 'start',
      incomplete: parsed.incomplete === true,
      held: parsed.held === true,
      cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined,
      seq: Number.isInteger(parsed.seq) ? Number(parsed.seq) : undefined,
      time: Number(parsed.time),
      ...(parsed.aborted === true ? { aborted: true } : {}),
    }
  })
}

export function skillFaultReadCount(faultDir: string): number {
  return readSkillFaultReads(faultDir).length
}

/** Wait for one fresh provider observation record after an explicit cut. */
export async function waitForSkillFaultRead(
  faultDir: string,
  afterCount: number,
  predicate: (read: SkillFaultRead) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<SkillFaultRead> {
  const started = Date.now()
  for (;;) {
    const read = readSkillFaultReads(faultDir).slice(afterCount).find(predicate)
    if (read !== undefined) return read
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no fresh provider observation within ${String(timeoutMs)}ms`)
    }
    await sleep(50)
  }
}

export interface CatalogApplied {
  readonly epoch: number
  readonly source: string
  readonly skills: number
  readonly issues: number
}

function parseCatalogApplied(line: string): CatalogApplied | undefined {
  if (!line.includes('catalog applied ')) return undefined
  const fields: Record<string, string> = {}
  for (const token of line.slice(line.indexOf('catalog applied ')).split(' ')) {
    const at = token.indexOf('=')
    if (at > 0) fields[token.slice(0, at)] = token.slice(at + 1)
  }
  const epoch = Number(fields.epoch)
  const skills = Number(fields.skills)
  const issues = Number(fields.issues)
  if (!Number.isInteger(epoch) || !Number.isInteger(skills) || !Number.isInteger(issues)
    || typeof fields.source !== 'string' || fields.source === '') return undefined
  return { epoch, source: fields.source, skills, issues }
}

/** The current byte offset of this Client's private catalog diagnostics log. */
export function catalogLogOffset(client: SplitProcessClient): number {
  if (client.catalogLogPath === null) throw new Error(`${client.label}: no catalog diagnostics log`)
  return existsSync(client.catalogLogPath) ? statSync(client.catalogLogPath).size : 0
}

/** Every complete `catalog applied` line this Client wrote after `fromOffset`. */
export function readCatalogApplies(client: SplitProcessClient, fromOffset: number): CatalogApplied[] {
  if (client.catalogLogPath === null) throw new Error(`${client.label}: no catalog diagnostics log`)
  if (!existsSync(client.catalogLogPath)) return []
  const bytes = readFileSync(client.catalogLogPath).subarray(fromOffset)
  return bytes.toString('utf8').split('\n')
    .flatMap(line => {
      const parsed = parseCatalogApplied(line)
      return parsed === undefined ? [] : [parsed]
    })
}

/** Wait for one fresh `catalog applied` line after an explicit byte cut. */
export async function waitForCatalogApply(
  client: SplitProcessClient,
  fromOffset: number,
  predicate: (applied: CatalogApplied) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<CatalogApplied> {
  const started = Date.now()
  for (;;) {
    const applied = readCatalogApplies(client, fromOffset).find(predicate)
    if (applied !== undefined) return applied
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching 'catalog applied' line within ${String(timeoutMs)}ms`)
    }
    await sleep(50)
  }
}
