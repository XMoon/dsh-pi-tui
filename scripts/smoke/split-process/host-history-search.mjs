/**
 * PR1 Host accepted-input history search: the REAL installed Host → official
 * durable Session event → private `piTuiHistorySearch` → authenticated Split
 * Client path.
 *
 * The scene starts ONE real Host and TWO real PTY surface Clients (different
 * OS PIDs, same isolated Host home). Client A submits unique prompts through
 * the normal surface; the case first proves the official persisted event
 * (`agent/inbox/spliced` / `user/message`) with the independent
 * `hostSessionEvents` reader, THEN Client B reads the private namespace on its
 * already-mounted `domains.remote.piTuiHistorySearch` through the
 * qualification-only `SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST` input.
 *
 * Pinned here: cross-Client exact occurrence identity (id, cwd, seq, time,
 * preview, content hash), exact-text recovery by chunks, both keyset pages and
 * cursor staleness, same-text distinct occurrences, Session/directory/All
 * scopes, official queue edit/remove/steer stability, real `/fork` inheritance,
 * event-time cwd changes and a clean Host restart replay.
 *
 * @module split-process/host-history-search
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'


import { SplitSmokeAssertionError } from '../../lib/split-smoke-diagnostics.mjs'
import { hostStatus, waitForSurfaceStatus } from '../../lib/split-smoke-processes.mjs'
import { readC1WorkEvents, waitForC1WorkEvent } from '../../lib/split-smoke-fixtures.mjs'
import {
  hostSessionEvents,
  waitForHostSessionEvent,
  waitForHostSessionEventAfter,
  waitForHostSessionHeader,
} from '../../lib/split-smoke-sessions.mjs'
import { createC1Scene } from './c1-scene.mjs'

function assert(condition, message) {
  if (!condition) throw new SplitSmokeAssertionError(message)
}

function textOfMessage(value) {
  if (value === null || typeof value !== 'object') return ''
  const content = value.content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
}

/** Whether one durable message is an official user-sourced admission, never an injected notice. */
function isAcceptedUserMessage(message) {
  return message !== null && typeof message === 'object'
    && typeof message.id === 'string' && message.id !== ''
    && message.source?.kind === 'user'
}

/** The first durable accepted message for `text` and the event that proved it. */
function acceptedMessage(events, text) {
  for (const event of events) {
    if (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)) {
      const message = event.data.inserted.find(candidate => textOfMessage(candidate) === text && isAcceptedUserMessage(candidate))
      if (message !== undefined) return { event, message }
    }
    if (event.type === 'user/message' && textOfMessage(event.data) === text && isAcceptedUserMessage(event.data)) {
      return { event, message: event.data }
    }
  }
  return undefined
}

/** Find the first durable event whose accepted text is exactly `text`. */
async function waitForAcceptedMessage(dshHome, sessionId, text, label, timeoutMs = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const events = hostSessionEvents(dshHome, sessionId)
    const found = events === undefined ? undefined : acceptedMessage(events, text)
    if (found !== undefined) return found
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new SplitSmokeAssertionError(`${label}: no durable accepted event for ${JSON.stringify(text)} in Session ${sessionId}`)
}

/** Send one prompt through the real Client surface; callers wait the durable event. */
async function submitPrompt(client, text) {
  client.send(`${text}\r`)
}

let probeSequence = 0

/** One qualification-only history-search request on the already-mounted Client namespace. */
async function probe(client, requestPath, request, label, timeoutMs = 120_000) {
  const nonce = `hsp-${String(process.pid)}-${String(++probeSequence)}`
  writeFileSync(requestPath, JSON.stringify({ nonce, ...request }), { mode: 0o600 })
  client.signalBusiness('SIGUSR2')
  const record = await client.waitFor(candidate => candidate.m4b2s === 'qualification'
    && candidate.op === 'history-search-proof'
    && candidate.nonce === nonce
    && (candidate.phase === 'result' || candidate.phase === 'failed'),
  `${label} history record`, timeoutMs)
  assert(record.phase === 'result', `${label}: the Client history read failed: ${JSON.stringify(record)}`)
  return record.answer
}

async function search(client, requestPath, request, label) {
  return probe(client, requestPath, { op: 'search', ...request }, label)
}

async function readSessionRecall(client, requestPath, request, label) {
  return probe(client, requestPath, { op: 'readSessionRecall', ...request }, label)
}

async function readBlankDirectoryRecall(client, requestPath, request, label) {
  return probe(client, requestPath, { op: 'readBlankDirectoryRecall', ...request }, label)
}

/** Wait until the optional Host witness proves ready or a definite ineligible target. */
async function blankDirectoryRecallSettled(client, requestPath, request, label, timeoutMs = 120_000) {
  const started = Date.now()
  let lastAnswer
  for (;;) {
    lastAnswer = await readBlankDirectoryRecall(client, requestPath, request, label)
    if (lastAnswer.kind === 'ready' || lastAnswer.kind === 'not-eligible') return lastAnswer
    assert(Date.now() - started < timeoutMs,
      `${label}: blank-directory recall did not settle: ${JSON.stringify(blankWitnessEvidence(lastAnswer))}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Wait for the bounded recall window of ONE target to leave `loading`. */
async function recallSettled(client, requestPath, sessionId, label, timeoutMs = 120_000) {
  const started = Date.now()
  for (;;) {
    const answer = await readSessionRecall(client, requestPath, { sessionId }, label)
    if (answer.kind === 'ready') return answer
    assert(answer.kind === 'loading' || answer.kind === 'incomplete',
      `${label}: unexpected recall state ${JSON.stringify(answer)}`)
    assert(Date.now() - started < timeoutMs, `${label}: the recall window never became ready`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}


/** Reach the ACTIVE All-directory scope from the captured default without
 *  assuming whether the resumed Session or a sessionless Directory default won
 *  the open. The active label is bracketed; an inactive label is not. */
async function reachAllScope(client, label) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const lines = await client.viewport()
    const historyRow = lines.find(line => line.includes('Input History'))
    if (historyRow?.includes('[All Directories]')) return
    client.send('\t')
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  const lines = await client.viewport()
  throw new SplitSmokeAssertionError(`${label}: History never reached the ACTIVE All scope: ${JSON.stringify(lines)}`)
}

/** Wait for the CURRENT Results region to paint the target's selected marker
 *  and its verified exact body, stable across two real frames. The transcript
 *  or query text alone is not a witness. */
async function waitForStableHistoryResult(client, target, label, timeoutMs = 120_000) {
  const started = Date.now()
  let previous = ''
  for (;;) {
    const lines = await client.viewport()
    const frame = lines.join('\n')
    const selected = lines.some(line => /^\s*>\s/u.test(line) && line.includes(target))
    const bodyReady = lines.some(line => line.includes('Copy All [Alt+C]'))
    const useReady = lines.some(line => line.includes('Use Selected [Enter]'))
    const results = lines.some(line => line.includes('Results ·'))
    if (selected && bodyReady && useReady && results && frame === previous) return lines
    previous = frame
    if (Date.now() - started > timeoutMs) {
      throw new SplitSmokeAssertionError(`${label}: the selected exact result never became the stable painted frame: ${JSON.stringify(lines)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 80))
  }
}

/** The ACTUAL composer row (the last prompt line), not a transcript echo. */
function composerDraftOf(lines) {
  const row = lines.filter(line => line.trimStart().startsWith('❯')).at(-1)
  if (row === undefined) return undefined
  const at = row.indexOf('❯')
  const draft = row.slice(at + '❯'.length).trim()
  return draft === '↑↓ Directory history' || /^…+$/u.test(draft) ? '' : draft
}

/** The visible recall projection (newest first) from accepted texts oldest-first. */
function visibleRecall(texts) {
  const out = []
  for (let index = texts.length - 1; index >= 0; index -= 1) {
    if (out.length > 0 && out[out.length - 1] === texts[index]) continue
    out.push(texts[index])
    if (out.length >= 100) break
  }
  return out
}

/** All accepted user texts of one Session in durable event order (IDs unique). */
function acceptedTextsOf(dshHome, sessionId) {
  const seen = new Set()
  const out = []
  for (const event of hostSessionEvents(dshHome, sessionId) ?? []) {
    const messages = event.type === 'agent/inbox/spliced'
      ? (event.data.inserted ?? [])
      : event.type === 'user/message' ? [event.data] : []
    for (const message of messages) {
      if (!isAcceptedUserMessage(message) || seen.has(message.id)) continue
      seen.add(message.id)
      out.push(textOfMessage(message))
    }
  }
  return out
}

/** All accepted user message IDs of one Session, sorted for before/after proof. */
function acceptedIdsOf(dshHome, sessionId) {
  const ids = new Set()
  for (const event of hostSessionEvents(dshHome, sessionId) ?? []) {
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted ?? []) {
        if (isAcceptedUserMessage(message)) ids.add(message.id)
      }
    } else if (event.type === 'user/message' && isAcceptedUserMessage(event.data)) {
      ids.add(event.data.id)
    }
  }
  return [...ids].sort()
}

function sessionHistoryCounts(dshHome, sessionId) {
  const events = hostSessionEvents(dshHome, sessionId) ?? []
  return {
    events: events.length,
    accepted: acceptedIdsOf(dshHome, sessionId).length,
    turnStarts: events.filter(event => event.type === 'turn/start').length,
  }
}

async function assertBlankSessionPersistence(dshHome, sessionId, cwd, label) {
  const header = await waitForHostSessionHeader(dshHome, sessionId, `${label} durable header`)
  assert(header.origin !== 'subagent', `${label}: /new published a child Session`)
  assert(header.cwd === cwd, `${label}: header cwd digest ${sha256(String(header.cwd))} != expected ${sha256(String(cwd))}`)
  const counts = sessionHistoryCounts(dshHome, sessionId)
  assert(counts.accepted === 0 && counts.turnStarts === 0,
    `${label}: persisted blank Session already has input/Turn evidence: ${JSON.stringify(counts)}`)
  return { header, counts }
}

async function openBlankSession(client, label, previousSessionId) {
  client.send('/new\r')
  const status = await waitForSurfaceStatus(client, record => record.sessionOpen === true
    && typeof record.openSessionId === 'string'
    && record.openSessionId !== previousSessionId, `${label} surface status`)
  await waitForComposerDraft(client, '', `${label} empty composer`, 60_000)
  return status.openSessionId
}

/** Restore one exact painted History row without submitting it. */
async function restoreHistoryScope({ client, dshHome, sessionId, scope, target, forbidden, label }) {
  const before = acceptedIdsOf(dshHome, sessionId)
  const turnStarts = sessionHistoryCounts(dshHome, sessionId).turnStarts
  client.send('\x12')
  await client.waitForScreen('Input History', `${label} History seat`, 120_000)
  await client.waitForScreen(scope, `${label} default scope`, 120_000)
  const frame = await waitForStableHistoryResult(client, target, `${label} stable selected result`)
  const capturedAt = new Date().toISOString()
  for (const text of forbidden) {
    assert(!frame.join('\n').includes(text), `${label}: foreign Directory text leaked into the frame: ${JSON.stringify(text)}`)
  }
  client.send('\r')
  await client.waitForScreenGone('Input History', `${label} restore closes History`, 30_000)
  await waitForComposerDraft(client, target, `${label} restored draft`)
  assert(JSON.stringify(acceptedIdsOf(dshHome, sessionId)) === JSON.stringify(before)
    && sessionHistoryCounts(dshHome, sessionId).turnStarts === turnStarts,
    `${label}: restoring the History row submitted or changed accepted input/Turn state`)
  return { frame, capturedAt }
}

function blankRecallIdentity(item) {
  return [item.sessionId, item.messageId, item.firstEventSeq, item.text]
}

/** Minimal real-PTY frame evidence; never copy metadata rows containing private paths. */
function ptyFrameWitness(client, lines, needles, capturedAt = new Date().toISOString()) {
  const keyLines = lines.map(line => line.trimEnd())
    .filter(line => needles.some(needle => line.includes(needle)))
  assert(keyLines.length > 0, `H6 frame witness has no key lines for ${JSON.stringify(needles)}`)
  return {
    capturedAt,
    columns: client.columns,
    rows: client.rows,
    keyLines,
  }
}

function blankWitnessEvidence(answer) {
  if (answer.kind !== 'ready') return answer
  return {
    kind: answer.kind,
    sessionId: answer.sessionId,
    cwdDigest: sha256(answer.cwd),
    items: answer.items,
  }
}

/** The FIRST non-empty ↑ must be exactly the expected newest row. An empty
 *  draft means the async seed has not committed yet, so the real key is sent
 *  again; any other text is an immediate failure (never skipped). */
async function waitForFirstExpectedRecall(client, expectedNewest, label, timeoutMs = 120_000) {
  const started = Date.now()
  for (;;) {
    const draft = composerDraftOf(await client.viewport())
    if (draft === expectedNewest) return
    assert(draft === undefined || draft === '',
      `${label}: first non-empty ↑ was ${JSON.stringify(draft)}, expected ${JSON.stringify(expectedNewest)}`)
    assert(Date.now() - started < timeoutMs, `${label}: the Host seed never became recallable`)
    client.send('\x1b[A')
    await new Promise(resolve => setTimeout(resolve, 60))
  }
}

/** Walk the ENTIRE expected ordered ↑ window (including a non-adjacent
 *  duplicate), then one step past it: a hidden/wrong row fails immediately. */
async function assertRecallBrowse(client, expected, label) {
  assert(expected.length >= 1, `${label}: empty expected window`)
  await waitForFirstExpectedRecall(client, expected[0], `${label} first`)
  for (let index = 1; index < expected.length; index += 1) {
    client.send('\x1b[A')
    await new Promise(resolve => setTimeout(resolve, 80))
    const draft = composerDraftOf(await client.viewport())
    assert(draft === expected[index],
      `${label}: browse position ${String(index)} is ${JSON.stringify(draft)}, expected ${JSON.stringify(expected[index])}`)
  }
  client.send('\x1b[A')
  await new Promise(resolve => setTimeout(resolve, 80))
  const edge = composerDraftOf(await client.viewport())
  assert(edge === expected[0] || edge === expected[expected.length - 1],
    `${label}: a row beyond the expected window appeared: ${JSON.stringify(edge)}`)
}

/** Walk the real ↓ sink from a recall browse position back to the saved empty
 *  draft. Ctrl+U is deliberately not used here: it can leave the base editor's
 *  browse mode while keeping the recalled text as a live draft. */
async function clearRecallComposer(client, label) {
  for (let step = 0; step < 30; step += 1) {
    if ((composerDraftOf(await client.viewport()) ?? '') === '') return
    client.send('\x1b[B')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  await waitForComposerDraft(client, '', label, 5_000)
}

/** Clear a real `/resume` command draft before the first recall key. No browse
 *  position exists yet, so Ctrl+U is safe here. */
async function clearResumeDraft(client, label) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    client.send('\x15')
    await new Promise(resolve => setTimeout(resolve, 50))
    if ((composerDraftOf(await client.viewport()) ?? '') === '') return
  }
  await waitForComposerDraft(client, '', label, 5_000)
}

/** Switch the SAME Client to a Session, wait for its real frame, then clear
 *  the `/resume` command draft before any recall key. */
async function resumeRecallSession(client, sessionId, marker, label) {
  client.send(`/resume ${sessionId}\r`)
  await client.waitForScreen(sessionId, `${label} header`, 120_000)
  await client.waitForScreen(marker, `${label} own content`, 120_000)
  await clearResumeDraft(client, `${label} /resume draft`)
  await waitForComposerDraft(client, '', `${label} empty draft`, 120_000)
}

async function waitForComposerDraft(client, target, label, timeoutMs = 30_000) {
  const started = Date.now()
  for (;;) {
    const lines = await client.viewport()
    if (composerDraftOf(lines) === target) return lines
    if (Date.now() - started > timeoutMs) {
      throw new SplitSmokeAssertionError(`${label}: the composer region does not hold the exact draft: ${JSON.stringify(lines)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
}

/** The UI leg: a real Ctrl+R on a packed Client reads the Host, restores the
 *  exact draft and submits only on the SECOND Enter, while the legacy JSONL
 *  sentinel stays byte-identical. */
async function runUiCtrlR({ client, dshHome, sessionId, target, legacySentinel, label, submitAfterRestore = true }) {
  const acceptedIds = () => new Set((hostSessionEvents(dshHome, sessionId) ?? [])
    .map(event => acceptedMessage([event], target)?.message?.id)
    .filter(id => typeof id === 'string'))
  const acceptedCount = () => acceptedIds().size
  const before = acceptedCount()
  const beforeIds = acceptedIds()
  client.send('\x12')
  await client.waitForScreen('Input History', `${label} History seat`, 120_000)
  await reachAllScope(client, `${label} All scope`)
  client.send(target)
  await waitForStableHistoryResult(client, target, `${label} stable selected result`)
  // ONE Restore Enter, admitted only against the stable selected marker and
  // verified body. If History remains mounted, this is a real product/harness
  // defect to record, never a reason to send the gesture twice.
  client.send('\r')
  const closeDeadline = Date.now() + 15_000
  while ((await client.viewport()).some(line => line.includes('Input History'))) {
    if (Date.now() > closeDeadline) {
      assert(false, `${label}: History stayed mounted after ONE Restore Enter: ${JSON.stringify(await client.viewport())}`)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  await waitForComposerDraft(client, target, `${label} exact composer draft`)
  assert(acceptedCount() === before,
    `${label}: the restore submitted the history row`)
  assertLegacyV1Untouched(legacySentinel)
  if (!submitAfterRestore) return
  client.send('\r')
  const submitDeadline = Date.now() + 120_000
  while (acceptedCount() < before + 1 && Date.now() < submitDeadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert(acceptedCount() === before + 1,
    `${label}: the second Enter did not produce exactly one official occurrence`)
  return (hostSessionEvents(dshHome, sessionId) ?? []).find((event) => {
    const id = acceptedMessage([event], target)?.message?.id
    return typeof id === 'string' && !beforeIds.has(id)
  })
}

/** Wait until the official index has observed one already-durable occurrence. */
async function waitForIndexedOccurrence(client, requestPath, request, messageId, label, timeoutMs = 120_000) {
  const started = Date.now()
  for (;;) {
    const answer = assertReady(await searchSettled(client, requestPath, request, label), label)
    if (answer.items.some(item => item.messageId === messageId)) return answer
    if (Date.now() - started > timeoutMs) {
      throw new SplitSmokeAssertionError(`${label}: the durable occurrence never entered the ready index: ${JSON.stringify(answer)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Read every page of one Owner search in order. */
async function readAllHistoryItems(client, requestPath, request, label) {
  const items = []
  let cursor
  for (let page = 0; page < 1000; page += 1) {
    const answer = assertReady(await searchSettled(client, requestPath, {
      ...request,
      ...(cursor === undefined ? {} : { cursor }),
    }, `${label} page ${String(page)}`), label)
    items.push(...answer.items)
    if (answer.nextCursor === null) return items
    cursor = answer.nextCursor
  }
  throw new SplitSmokeAssertionError(`${label}: pagination did not terminate`)
}

/** The comparable semantic identity of one accepted occurrence. */
function historySemantic(item) {
  return {
    sessionId: item.sessionId,
    messageId: item.messageId,
    firstEventSeq: item.firstEventSeq,
    acceptedAt: item.acceptedAt,
    effectiveCwd: item.effectiveCwd,
    preview: item.preview,
    contentLength: item.contentLength,
    contentSha256: item.contentSha256,
    hasNonText: item.hasNonText,
  }
}

async function readText(client, requestPath, request, label) {
  return probe(client, requestPath, { op: 'readText', ...request }, label)
}

/** Poll the search until the asynchronous index leaves `loading`. */
async function searchSettled(client, requestPath, request, label, timeoutMs = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const answer = await search(client, requestPath, request, label)
    if (answer.kind !== 'loading') return answer
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new SplitSmokeAssertionError(`${label}: history search stayed loading for ${String(timeoutMs)}ms`)
}

function assertReady(answer, label) {
  assert(answer.kind === 'ready', `${label}: expected ready, got ${JSON.stringify(answer)}`)
  return answer
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Read one occurrence's exact text through bounded chunks and prove identity. */
async function readFullText(client, requestPath, item, label, chunkLimit = 5) {
  const parts = []
  let offset = 0
  for (let pages = 0; pages < 10_000; pages += 1) {
    const answer = await readText(client, requestPath, {
      sessionId: item.sessionId,
      messageId: item.messageId,
      contentSha256: item.contentSha256,
      offset,
      limit: chunkLimit,
    }, `${label} chunk ${String(offset)}`)
    assert(answer.kind === 'ready', `${label}: readText at ${String(offset)} returned ${JSON.stringify(answer)}`)
    assert(answer.contentLength === item.contentLength,
      `${label}: readText contentLength ${String(answer.contentLength)} != item ${String(item.contentLength)}`)
    parts.push(answer.chunk)
    if (answer.nextOffset === null) break
    assert(answer.nextOffset > offset, `${label}: readText did not advance (offset ${String(offset)} -> ${String(answer.nextOffset)})`)
    offset = answer.nextOffset
  }
  return parts.join('')
}

/**
 * Test-only child writer source. It is executed by a SEPARATE Node process
 * against the isolated installed DSH family (resolved from the installation
 * harness), never against this workspace's modules. It only uses official
 * persistence handles and reports its PID/versions/closed facts.
 */
const INSTALLED_WRITER_SOURCE = String.raw`
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const require = createRequire(process.env.HSP_HARNESS_PACKAGE)
const load = async (id) => import(pathToFileURL(require.resolve(id)).href)
const manifest = (id) => JSON.parse(readFileSync(require.resolve(id + '/package.json'), 'utf8'))
const { Context } = await load('@deepseek-ai/cordis')
const Jsonl = await load('@deepseek-ai/dsh-session-persistence-jsonl')
const { SESSION_FORMAT_VERSION, SessionId } = await load('@deepseek-ai/dsh-session')
const spec = JSON.parse(process.env.HSP_WRITER_SPEC)
const facts = {
  pid: process.pid,
  writer: 'installed-official',
  closed: false,
  versions: {
    jsonl: manifest('@deepseek-ai/dsh-session-persistence-jsonl').version,
    seam: manifest('@deepseek-ai/dsh-session-persistence').version,
    session: manifest('@deepseek-ai/dsh-session').version,
  },
}
const ctx = new Context()
let handle
try {
  await ctx.plugin(Jsonl, { root: spec.root })
  const persistence = ctx.reflect.get('sessionPersistence')
  if (spec.op === 'create') {
    handle = await persistence.create({
      version: SESSION_FORMAT_VERSION,
      id: SessionId(spec.id),
      createdAt: Date.now(),
      cwd: spec.cwd,
      isSeeded: false,
    })
  } else {
    handle = await persistence.open(SessionId(spec.id), 'write')
  }
  const events = spec.events.map((event) => ({
    type: 'user/message',
    seq: event.seq,
    time: Date.now() + event.seq,
    surfaceOp: 'append',
    data: {
      id: event.id,
      role: 'user',
      content: [{ type: 'text', text: event.text }],
      // An uncorrelated input is an official legal user source: only the
      // producer kind classifies it.
      source: event.rpcId === undefined ? { kind: 'user' } : { kind: 'user', rpcId: event.rpcId },
    },
  }))
  if (events.length > 0) await handle.append(events)
  await handle.flush()
  await handle.close()
  facts.closed = true
} finally {
  await ctx.fiber.dispose()
}
console.log(JSON.stringify(facts))
`

/** Run ONE isolated installed-family write child and prove its terminal facts. */
async function runInstalledWriter(installation, workDir, spec) {
  const scriptPath = join(workDir, `.hsp-installed-writer-${String(process.pid)}-${Date.now().toString(36)}.mjs`)
  writeFileSync(scriptPath, INSTALLED_WRITER_SOURCE, { mode: 0o600 })
  const child = spawn(process.execPath, [scriptPath], {
    cwd: installation.harnessDir,
    env: {
      ...process.env,
      HSP_HARNESS_PACKAGE: installation.anchor,
      HSP_WRITER_SPEC: JSON.stringify(spec),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))
  }).then(result => result)
  assert(code.exitCode === 0, `installed writer exited ${JSON.stringify(code)}: ${stderr}`)
  const facts = JSON.parse(stdout.trim().split('\n').at(-1))
  assert(facts.pid === child.pid, `installed writer PID ${String(facts.pid)} != spawned ${String(child.pid)}`)
  assert(facts.writer === 'installed-official' && facts.closed === true,
    `installed writer did not report an official closed handle: ${JSON.stringify(facts)}`)
  appendFileSync(join(workDir, 'installed-writer-facts.jsonl'), `${JSON.stringify({
    ...facts,
    parentPid: process.pid,
    exit: code,
    op: spec.op,
    id: spec.id,
    seqs: spec.events.map(event => event.seq),
  })}\n`, { mode: 0o600 })
  return facts
}

/** Create ONE cold official current-format Session with an installed child writer. */
async function seedOfficialColdSession(installation, dshHome, workDir, { id, cwd, texts, uncorrelatedTexts = [] }) {
  const facts = await runInstalledWriter(installation, workDir, {
    op: 'create',
    root: join(dshHome, 'sessions'),
    id,
    cwd,
    events: texts.map((text, seq) => ({
      seq,
      id: `seed-${id}-${String(seq)}`,
      text,
      ...(uncorrelatedTexts.includes(text) ? {} : { rpcId: `seed-rpc-${id}-${String(seq)}` }),
    })),
  })
  return facts
}

/** Append ONE official accepted event to a cold Session with the installed child writer. */
async function appendOfficialColdEvent(installation, dshHome, workDir, sessionId, { text, seq }) {
  const facts = await runInstalledWriter(installation, workDir, {
    op: 'open',
    root: join(dshHome, 'sessions'),
    id: sessionId,
    events: [{
      seq,
      id: `append-${sessionId}-${String(seq)}`,
      text,
      rpcId: `append-rpc-${sessionId}-${String(seq)}`,
    }],
  })
  return facts
}

/** Write a legacy v1 file set and capture its full observable identity. */
function writeLegacyV1Sentinel(profileDir) {
  const historyDir = join(profileDir, '.dsh-pi-tui', 'history-search')
  mkdirSync(join(profileDir, '.dsh-pi-tui'), { recursive: true, mode: 0o700 })
  mkdirSync(historyDir, { recursive: true, mode: 0o700 })
  chmodSync(join(profileDir, '.dsh-pi-tui'), 0o700)
  chmodSync(historyDir, 0o700)
  const dbPath = join(historyDir, 'v1.sqlite')
  const snapshot = new Map()
  for (const [suffix, contents] of [['', 'legacy-v1-main'], ['-wal', 'legacy-v1-wal'], ['-shm', 'legacy-v1-shm']]) {
    const file = `${dbPath}${suffix}`
    writeFileSync(file, contents, { mode: 0o600 })
    const stat = lstatSync(file)
    snapshot.set(suffix, {
      bytes: readFileSync(file),
      ino: stat.ino,
      mode: stat.mode,
      mtimeMs: stat.mtimeMs,
    })
  }
  return { dbPath, snapshot }
}

/** Verify the legacy v1 file set is byte/mode/inode identical and never renamed. */
function assertLegacyV1Untouched(sentinel) {
  for (const [suffix, before] of sentinel.snapshot) {
    const file = `${sentinel.dbPath}${suffix}`
    const after = lstatSync(file)
    assert(readFileSync(file).equals(before.bytes), `the legacy v1${suffix} bytes changed`)
    assert(after.ino === before.ino, `the legacy v1${suffix} inode was replaced`)
    assert(after.mode === before.mode, `the legacy v1${suffix} mode changed`)
    assert(after.mtimeMs === before.mtimeMs, `the legacy v1${suffix} was rewritten`)
  }
}

/** The last bootstrap diagnostics record of one Host debug log. */
function bootstrapCounters(logPath) {
  if (!existsSync(logPath)) return undefined
  const lines = readFileSync(logPath, 'utf8').split('\n')
  const line = [...lines].reverse().find(candidate => candidate.includes('history-search.bootstrap.end'))
  if (line === undefined) return undefined
  const fields = {}
  for (const part of line.split(' ')) {
    const match = /^([A-Za-z][A-Za-z]+)=(.+)$/u.exec(part)
    if (match !== null) fields[match[1]] = match[2]
  }
  return fields
}

/** Wait until a Host's bootstrap diagnostics record exists. */
async function waitForBootstrapCounters(logPath, label, timeoutMs = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const counters = bootstrapCounters(logPath)
    if (counters !== undefined) return counters
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new SplitSmokeAssertionError(`${label}: no history-search.bootstrap.end record in ${logPath}`)
}

/** Read the derived v3 database (Host exited, no writer) without touching sources. */
function inspectDerivedHistory(profileDir) {
  const dbPath = join(profileDir, '.dsh-pi-tui', 'history-search', 'v3.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const userVersion = db.prepare('PRAGMA user_version').get().user_version
    const sessions = db.prepare('SELECT COUNT(*) AS count FROM history_sessions').get().count
    const proofs = db.prepare('SELECT COUNT(*) AS count FROM history_source_proofs').get().count
    return { dbPath, userVersion, sessions, proofs }
  } finally {
    db.close()
  }
}

/** Read one committed proof row, if present (Host stopped). */
function sourceProofOf(profileDir, sessionId) {
  const dbPath = join(profileDir, '.dsh-pi-tui', 'history-search', 'v3.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare('SELECT source_revision, checkpoint_hash, source_path FROM history_source_proofs WHERE session_id = ?').get(sessionId)
  } finally {
    db.close()
  }
}

/**
 * One test-only Host plugin installed only into THIS smoke's isolated profile.
 * It uses official Host services (workingDirectory/sessionController) to
 * exercise event-time cwd changes and real queue edit/remove while a Turn is
 * held; it writes bounded proof lines and never touches production code.
 */
const EXTRA_FIXTURE_PATH = fileURLToPath(new URL('../../fixtures/host-history-search-extra.mjs', import.meta.url))

/** Install the one test-only extra row into this scene's isolated patch. */
function installExtraFixture(scene, workDir) {
  const fixturePath = join(workDir, 'host-history-search-extra.mjs')
  writeFileSync(fixturePath, readFileSync(EXTRA_FIXTURE_PATH, 'utf8'), { mode: 0o600 })
  appendFileSync(scene.c1Work.patchPath,
    `\n- insert:\n    - id: host-history-search-extra\n      name: '${pathToFileURL(fixturePath).href}'\n      inject: [agents, workingDirectory, sessionController]\n`,
    { mode: 0o600 })
}

function extraProofEvents(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
}

async function waitForExtraProof(path, kind, label, timeoutMs = 120_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const event = extraProofEvents(path).find(candidate => candidate.kind === kind)
    if (event !== undefined) return event
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new SplitSmokeAssertionError(`${label}: no extra Host proof ${kind}`)
}

/** The real installed Split accepted-input history search case. */
export async function runHostHistorySearch(context) {
  const { workDir, trace } = context
  let dshHome = context.dshHome
  const scene = createC1Scene(context)
  installExtraFixture(scene, workDir)
  const requestPath = join(workDir, 'host-history-search-request.json')
  const unique = `hsp-a-unique-pr1-${String(process.pid)}-${Date.now().toString(36)}`
  let sessionId
  let uiSessionId
  let clientA
  let clientB
  let host
  let firstEvent
  let firstMessage

  const sentinelId = 'hsp-cold-sentinel'
  const emptySentinelId = 'hsp-cold-empty'
  const sentinelTexts = ['hsp-sentinel-alpha', 'hsp-sentinel-beta']
  const logA = join(workDir, 'history-search-host-a.log')
  const logB = join(workDir, 'history-search-host-b.log')
  const logC = join(workDir, 'history-search-host-c.log')
  const logD = join(workDir, 'history-search-host-d.log')
  let legacySentinel
  let thirdHost
  let fourthHost

  try {
    // Cold official sentinels + a legacy v1 file set exist BEFORE the first
    // Host: neither is ever resumed, so their durable proof lifecycle is the
    // only thing the restarts exercise.
    const sentinelCwd = realpathSync(workDir)
    await seedOfficialColdSession(context.installation, dshHome, workDir, {
      id: sentinelId,
      cwd: sentinelCwd,
      texts: sentinelTexts,
      // ONE real official accepted input carries no request correlation; only
      // its official `source.kind` may classify it.
      uncorrelatedTexts: [sentinelTexts[1]],
    })
    await seedOfficialColdSession(context.installation, dshHome, workDir, { id: emptySentinelId, cwd: sentinelCwd, texts: [] })
    legacySentinel = writeLegacyV1Sentinel(context.installation.profileDir)

    const firstHost = await scene.startC1Host('history-search', 'history host 1', {
      DSH_PI_TUI_LOG: logA,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    host = firstHost.host
    const hostPid = firstHost.ready.pid
    assert(Number.isInteger(hostPid), 'host history search: the Host did not publish a real PID')
    const hostStatusBefore = await hostStatus(host)
    assert(hostStatusBefore.localHost !== undefined, 'host history search: the Host has no local identity')

    const clientAResult = await scene.startC1Client('history client A', {
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    })
    clientA = clientAResult.client
    sessionId = await scene.openC1Session(clientA, unique, 'history client A first prompt')
    assert(typeof sessionId === 'string' && sessionId !== '', 'host history search: Client A did not open a Host Session')
    const header = await waitForHostSessionHeader(dshHome, sessionId, 'host history search durable Session header')
    assert(typeof header.cwd === 'string' && header.cwd !== '',
      `host history search: the durable Session header has no cwd: ${JSON.stringify(header)}`)

    // Oracle FIRST: the prompt is proven by the official durable Session log.
    const accepted = await waitForAcceptedMessage(dshHome, sessionId, unique, 'host history search first accepted message')
    firstEvent = accepted.event
    firstMessage = accepted.message
    assert(isAcceptedUserMessage(firstMessage),
      `host history search: the accepted message is not a user-sourced admission: ${JSON.stringify(firstMessage)}`)
    assert(firstEvent.type === 'agent/inbox/spliced' || firstEvent.type === 'user/message',
      `host history search: unexpected acceptance event ${firstEvent.type}`)

    const clientBResult = await scene.startC1Client('history client B', {
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    })
    clientB = clientBResult.client
    assert(clientAResult.ready.pid !== clientBResult.ready.pid,
      'host history search: Client A and Client B must be two different real PIDs')
    assert(clientAResult.ready.pid !== hostPid && clientBResult.ready.pid !== hostPid,
      'host history search: the Clients and Host must be three different real PIDs')

    // ── W01: Client B reads a message Client A submitted. ───────────────────
    const firstAnswer = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'all', query: unique, limit: 25,
    }, 'host history search W01'), 'W01')
    assert(typeof firstAnswer.generation === 'string' && firstAnswer.generation !== '',
      'W01: the ready answer carries no index generation')
    assert(firstAnswer.items.length === 1, `W01: expected exactly one item, got ${JSON.stringify(firstAnswer.items)}`)
    const firstItem = firstAnswer.items[0]
    assert(firstItem.sessionId === sessionId, `W01: wrong Session id ${JSON.stringify(firstItem)}`)
    assert(firstItem.messageId === firstMessage.id, `W01: wrong message id ${JSON.stringify(firstItem)}`)
    assert(firstItem.preview === unique, `W01: wrong preview ${JSON.stringify(firstItem.preview)}`)
    assert(firstItem.contentLength === unique.length, `W01: wrong contentLength ${String(firstItem.contentLength)}`)
    assert(firstItem.contentSha256 === sha256(unique), 'W01: wrong immutable content hash')
    assert(firstItem.effectiveCwd === header.cwd, `W01: wrong cwd ${JSON.stringify({ item: firstItem.effectiveCwd, header: header.cwd })}`)
    assert(firstItem.firstEventSeq === firstEvent.seq,
      `W01: firstEventSeq ${String(firstItem.firstEventSeq)} != durable event seq ${String(firstEvent.seq)}`)
    assert(firstItem.acceptedAt === firstEvent.time,
      `W01: acceptedAt ${String(firstItem.acceptedAt)} != durable event time ${String(firstEvent.time)}`)
    assert(firstItem.hasNonText === false, 'W01: a pure-text prompt was marked hasNonText')
    assert(firstAnswer.nextCursor === null, 'W01: a one-row answer must not claim a next page')

    // W01b: the exact original text is recoverable through bounded chunks.
    const fullText = await readFullText(clientB, requestPath, firstItem, 'W01b exact text')
    assert(fullText === unique, `W01b: chunked readText changed the original text: ${JSON.stringify(fullText)}`)
    const wrongHash = await readText(clientB, requestPath, {
      sessionId: firstItem.sessionId,
      messageId: firstItem.messageId,
      contentSha256: sha256('not the accepted text'),
      offset: 0,
      limit: 16,
    }, 'W01b stale content')
    assert(wrongHash.kind === 'unavailable' && wrongHash.reason === 'stale-content',
      `W01b: a wrong content hash did not fail closed: ${JSON.stringify(wrongHash)}`)
    const unknownMessage = await readText(clientB, requestPath, {
      sessionId: firstItem.sessionId,
      messageId: 'hsp-unknown-message-id',
      contentSha256: sha256(unique),
      offset: 0,
      limit: 16,
    }, 'W01b unknown message')
    assert(unknownMessage.kind === 'unavailable' && unknownMessage.reason === 'not-found',
      `W01b: an unknown message did not report not-found: ${JSON.stringify(unknownMessage)}`)

    // ── W01c: the bounded session-recall window on the SAME private wire. ──
    // Client B reads the accepted occurrence of the Session Client A created;
    // the window is normalized, newest-first and never exceeds 100 rows.
    const recall = await recallSettled(clientB, requestPath, sessionId, 'host history W01c recall')
    assert(recall.sessionId === sessionId, `W01c: recall answered for ${JSON.stringify(recall.sessionId)}`)
    assert(recall.items.length >= 1 && recall.items.length <= 100,
      `W01c: recall window size ${String(recall.items.length)} is outside 1..100`)
    const recalled = recall.items.find(item => item.messageId === firstMessage.id)
    assert(recalled !== undefined, `W01c: the accepted occurrence is missing from recall: ${JSON.stringify(recall.items)}`)
    assert(recalled.text === unique, `W01c: recall changed the original text: ${JSON.stringify(recalled.text)}`)
    assert(recalled.firstEventSeq === firstEvent.seq, 'W01c: recall lost the first-admission identity')
    assert(recalled.rpcId === undefined || (typeof recalled.rpcId === 'string' && recalled.rpcId !== ''),
      'W01c: recall carried an unusable optional rpcId')

    // ── W07: the REAL packed Ctrl+R UI on an INDEPENDENT Client B. ─────────
    // Client B resumes the Session Client A created; the seed occurrence is
    // Client A's accepted line, and B's own open must find it in All.
    const uiTarget = unique
    uiSessionId = sessionId
    clientB.send(`/resume ${sessionId}\r`)
    await clientB.waitForScreen(unique, 'history client B resumed A Session', 120_000)
    const uiAccepted = await runUiCtrlR({
      client: clientB,
      dshHome,
      sessionId: uiSessionId,
      target: uiTarget,
      legacySentinel,
      label: 'W07 packed Ctrl+R on independent Client B',
    })
    assert(uiAccepted !== undefined, 'W07: the second Enter produced no accepted occurrence event')
    const uiAcceptedMessage = acceptedMessage([uiAccepted], uiTarget)?.message
    assert(uiAcceptedMessage !== undefined && typeof uiAcceptedMessage.id === 'string',
      'W07: the second Enter produced no accepted user-rpc message')
    // The durable event exists before the Host index observes it. Wait for the
    // ready index to include this exact occurrence before the next query.
    await waitForIndexedOccurrence(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 25,
    }, uiAcceptedMessage.id, 'W07 indexed occurrence')

    // ── W02a: the same text submitted twice keeps two message ids. ───────────
    const afterFirst = hostSessionEvents(dshHome, sessionId)?.length ?? 0
    await submitPrompt(clientA, unique)
    const secondAccepted = await waitForHostSessionEventAfter(
      dshHome,
      sessionId,
      afterFirst,
      event => (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)
        && event.data.inserted.some(candidate => textOfMessage(candidate) === unique))
        || (event.type === 'user/message' && textOfMessage(event.data) === unique),
      'host history search second accepted message',
    )
    const secondMessage = secondAccepted.type === 'agent/inbox/spliced'
      ? secondAccepted.data.inserted.find(candidate => textOfMessage(candidate) === unique && isAcceptedUserMessage(candidate))
      : secondAccepted.data
    assert(isAcceptedUserMessage(secondMessage) && secondMessage.id !== firstMessage.id,
      `W02: the second submission did not produce a distinct accepted message id: ${JSON.stringify(secondMessage)}`)
    const duplicateAnswer = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'all', query: unique, limit: 25,
    }, 'host history search W02 duplicates'), 'W02 duplicates')
    assert(duplicateAnswer.items.length === 3, `W02: expected three occurrences, got ${JSON.stringify(duplicateAnswer.items)}`)
    assert(new Set(duplicateAnswer.items.map(item => item.messageId)).size === 3,
      'W02: two same-text submissions collapsed to one message id')

    // ── W02b: a consumed user/message does not create a second occurrence. ──
    const consumed = await waitForHostSessionEvent(
      dshHome,
      sessionId,
      event => event.type === 'user/message' && textOfMessage(event.data) === unique,
      'host history search consumed user/message',
    )
    assert(consumed.type === 'user/message', 'W02: the consumed event is not user/message')
    const afterConsume = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'all', query: unique, limit: 25,
    }, 'host history search W02 consume'), 'W02 consume')
    assert(afterConsume.items.length === 3, `W02: consume changed the occurrence count: ${JSON.stringify(afterConsume.items)}`)

    // ── S01: two keyset pages, then a stale cursor after a new mutation. ─────
    const firstPage = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 1,
    }, 'host history search S01 first page'), 'S01 first page')
    assert(firstPage.items.length === 1, 'S01: the first keyset page must hold one row')
    assert(typeof firstPage.nextCursor === 'string' && firstPage.nextCursor !== '',
      'S01: a non-final page must carry a cursor')
    const secondPage = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 1, cursor: firstPage.nextCursor,
    }, 'host history search S01 second page'), 'S01 second page')
    assert(secondPage.items.length === 1, 'S01: the second keyset page must hold the other row')
    assert(secondPage.items[0].messageId !== firstPage.items[0].messageId,
      'S01: the two keyset pages returned the same occurrence')
    assert(typeof secondPage.nextCursor === 'string' && secondPage.nextCursor !== '',
      'S01: a non-final second page must carry a cursor')
    const thirdPage = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 1, cursor: secondPage.nextCursor,
    }, 'host history search S01 third page'), 'S01 third page')
    assert(thirdPage.items.length === 1, 'S01: the third keyset page must hold the last row')
    assert(thirdPage.items[0].messageId !== firstPage.items[0].messageId
      && thirdPage.items[0].messageId !== secondPage.items[0].messageId,
    'S01: the third keyset page repeated an occurrence')
    assert(thirdPage.nextCursor === null, 'S01: the final page must not carry a cursor')
    const thirdText = `hsp-third-${String(Date.now().toString(36))}`
    await submitPrompt(clientA, thirdText)
    await waitForAcceptedMessage(dshHome, sessionId, thirdText, 'host history search S01 third accepted')
    await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId, query: thirdText, limit: 25,
    }, 'host history search S01 mutation observed')
    const staleCursor = await search(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 1, cursor: firstPage.nextCursor,
    }, 'host history search S01 stale cursor')
    assert(staleCursor.kind === 'stale' && staleCursor.reason === 'cursor-stale',
      `S01: a cursor from the previous index revision was not rejected: ${JSON.stringify(staleCursor)}`)

    // ── W02c: the Session and directory scopes address the same facts. ───────
    const sessionAnswer = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 25,
    }, 'host history search W02 session scope'), 'W02 session')
    assert(sessionAnswer.items.length === 3, `W02 session scope returned ${String(sessionAnswer.items.length)} items`)
    const directoryAnswer = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'directory', cwd: header.cwd, query: unique, limit: 25,
    }, 'host history search W02 directory scope'), 'W02 directory')
    assert(directoryAnswer.items.length === 3, `W02 directory scope returned ${String(directoryAnswer.items.length)} items`)
    const wrongDirectory = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'directory', cwd: join(workDir, 'wrong-directory'), query: unique, limit: 25,
    }, 'host history search W02 wrong directory'), 'W02 wrong directory')
    assert(wrongDirectory.items.length === 0, 'W02 wrong directory returned foreign entries')

    const beforeIds = duplicateAnswer.items.map(item => item.messageId).sort()

    // ── W03: clean Host restart replays the SAME occurrence identities. ─────
    await scene.exitC1Client(clientB, 'history client B exit')
    clientB = undefined
    await scene.exitC1Client(clientA, 'history client A exit')
    clientA = undefined
    await scene.stopC1Host(host)
    host = undefined

    const restarted = await scene.startC1Host('history-search', 'history host 2', {
      DSH_PI_TUI_LOG: logB,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    host = restarted.host
    assert(restarted.ready.pid !== hostPid,
      `W03: the restarted Host reused the first Host PID ${String(restarted.ready.pid)}`)
    assert(restarted.ready.localHost?.instanceId !== firstHost.ready.localHost?.instanceId,
      'W03: the restarted Host reused the first Host instance identity')
    const restartedClient = await scene.startC1Client('history client B restart', {
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    })
    clientB = restartedClient.client
    const restartAnswer = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 25,
    }, 'host history search W03 restart'), 'W03 restart')
    assert(restartAnswer.items.length === 3, `W03: restart returned ${String(restartAnswer.items.length)} occurrences`)
    assert(JSON.stringify(restartAnswer.items.map(item => item.messageId).sort()) === JSON.stringify(beforeIds),
      `W03: restart changed occurrence identities: ${JSON.stringify({
        before: beforeIds,
        after: restartAnswer.items.map(item => item.messageId).sort(),
      })}`)
    const durableEvents = hostSessionEvents(dshHome, sessionId) ?? []
    // The indexed acceptance time is the official inbox admission time (the
    // first durable splice), not the later user/message projection.
    const admissionTimeOf = id => durableEvents
      .find(event => event.type === 'agent/inbox/spliced'
        && Array.isArray(event.data?.inserted)
        && event.data.inserted.some(message => message?.id === id))?.time
    const firstAdmissionTime = admissionTimeOf(firstMessage.id)
    const secondAdmissionTime = admissionTimeOf(secondMessage.id)
    const uiAdmissionTime = admissionTimeOf(uiAcceptedMessage.id)
    assert(firstAdmissionTime !== undefined, 'W01: the first occurrence has no durable admission event')
    assert(secondAdmissionTime !== undefined, 'W02: the duplicate occurrence has no durable admission event')
    assert(uiAdmissionTime !== undefined, 'W07: the accepted occurrence has no durable admission event')
    const expectedTimes = new Map([
      [firstMessage.id, firstAdmissionTime],
      [secondMessage.id, secondAdmissionTime],
      [uiAcceptedMessage.id, uiAdmissionTime],
    ])
    assert(restartAnswer.items.every(item => item.preview === unique && item.effectiveCwd === header.cwd
      && item.acceptedAt === expectedTimes.get(item.messageId)),
    `W03: restart changed preview, event cwd or acceptedAt: ${JSON.stringify({
      items: restartAnswer.items.map(item => ({ id: item.messageId, preview: item.preview,
        cwd: item.effectiveCwd, acceptedAt: item.acceptedAt,
        expected: expectedTimes.get(item.messageId) })),
      headerCwd: header.cwd,
    })}`)
    const restartText = await readFullText(clientB, requestPath, restartAnswer.items[0], 'W03 restart exact text')
    assert(restartText === unique, 'W03: restart changed the recoverable original text')

    // The restarted Client must recover Client B's original accepted line
    // through the real Ctrl+R UI, not only the private probe.
    clientB.send('\x12')
    await clientB.waitForScreen('Input History', 'W03 restart Ctrl+R seat', 120_000)
    // The restarted Client has no live Session but a confirmed Workspace, so
    // History opens on Directory; ONE scope tick reaches All.
    clientB.send('\t')
    await clientB.waitForScreen('[All Directories]', 'W03 restart All scope', 120_000)
    clientB.send(uiTarget)
    await waitForStableHistoryResult(clientB, uiTarget, 'W03 restart stable selected result')
    clientB.send('\x1b')
    await clientB.waitForScreen('❯', 'W03 restart History closed back to Composer', 30_000)

    // ── W04: a third real Host reuses the committed cold proofs. ───────────
    await scene.exitC1Client(clientB, 'history client B exit')
    clientB = undefined
    await scene.stopC1Host(host)
    host = undefined
    await scene.awaitSceneSeatFree()
    const countersB = await waitForBootstrapCounters(logB, 'W03 restarted host')
    assert(Number(countersB.sourceProofHit) >= 2,
      `W04: the restarted Host reused no cold sentinel proof: ${JSON.stringify(countersB)}`)
    thirdHost = await scene.startC1Host('history-search', 'history host 3', {
      DSH_PI_TUI_LOG: logC,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    host = thirdHost.host
    assert(thirdHost.ready.pid !== restarted.ready.pid,
      `W04: the third Host reused the second Host PID ${String(thirdHost.ready.pid)}`)
    assert(thirdHost.ready.localHost?.instanceId !== restarted.ready.localHost?.instanceId,
      'W04: the third Host reused the second Host instance identity')
    const clientCResult = await scene.startC1Client('history client C', {
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    })
    clientB = clientCResult.client
    const sentinelAnswer = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId: sentinelId, query: 'hsp-sentinel-', limit: 25,
    }, 'host history search W04 sentinel'), 'W04 sentinel')
    assert(sentinelAnswer.items.length === 2,
      `W04: the reused cold sentinel projection returned ${JSON.stringify(sentinelAnswer.items)}`)
    assert(JSON.stringify(sentinelAnswer.items.map(item => item.preview).sort()) === JSON.stringify([...sentinelTexts].sort()),
      'W04: the reused cold sentinel changed its accepted previews')
    // The independent oracle proves the sentinel's second accepted input was
    // really written WITHOUT rpcId; the product must still index it exactly.
    const sentinelEvents = hostSessionEvents(dshHome, sentinelId) ?? []
    const sentinelBeta = acceptedMessage(sentinelEvents, sentinelTexts[1])
    assert(sentinelBeta !== undefined, 'W04: the oracle found no durable no-rpcId sentinel input')
    assert(sentinelBeta.message.source?.kind === 'user' && sentinelBeta.message.source?.rpcId === undefined,
      `W04: the sentinel input is not an uncorrelated user source: ${JSON.stringify(sentinelBeta.message.source)}`)
    const sentinelBetaItem = sentinelAnswer.items.find(item => item.messageId === sentinelBeta.message.id)
    assert(sentinelBetaItem !== undefined, 'W04: the no-rpcId sentinel occurrence is missing from the projection')
    const sentinelBetaText = await readFullText(clientB, requestPath, sentinelBetaItem, 'W04 no-rpcId sentinel text')
    assert(sentinelBetaText === sentinelTexts[1],
      `W04: readText did not recover the no-rpcId accepted text: ${JSON.stringify(sentinelBetaText)}`)
    const emptyAnswer = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId: emptySentinelId, query: '', limit: 25,
    }, 'host history search W04 empty sentinel'), 'W04 empty sentinel')
    assert(emptyAnswer.items.length === 0, 'W04: a header-only cold sentinel produced a phantom occurrence')
    const targetAgain = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 25,
    }, 'host history search W04 target'), 'W04 target')
    assert(targetAgain.items.length === 3 && JSON.stringify(targetAgain.items.map(item => item.messageId).sort())
      === JSON.stringify(beforeIds), 'W04: the reused proof changed the target occurrence identities')
    const countersC = await waitForBootstrapCounters(logC, 'W04 host')
    assert(Number(countersC.sourceProofHit) >= 3,
      `W04: the all-cold restart reused no proof: ${JSON.stringify(countersC)}`)
    for (const field of ['directPersistenceOpenCalls', 'directPersistenceReadCalls', 'directPersistenceStatCalls', 'replayAttempted']) {
      assert(Number(countersC[field]) === 0,
        `W04: a stable eligible cold corpus performed ${field}=${String(countersC[field])}`)
    }
    await scene.exitC1Client(clientB, 'history client C exit')
    clientB = undefined
    await scene.stopC1Host(host)
    host = undefined
    await scene.awaitSceneSeatFree()

    // ── W05: one offline official append is the ONLY rebuilt source. ───────
    const appendedText = 'hsp-sentinel-appended'
    await appendOfficialColdEvent(context.installation, dshHome, workDir, sentinelId, { text: appendedText, seq: sentinelTexts.length })
    fourthHost = await scene.startC1Host('history-search', 'history host 4', {
      DSH_PI_TUI_LOG: logD,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    host = fourthHost.host
    assert(fourthHost.ready.pid !== thirdHost.ready.pid && fourthHost.ready.pid !== restarted.ready.pid,
      'W05: the fourth Host reused a previous PID')
    assert(fourthHost.ready.localHost?.instanceId !== thirdHost.ready.localHost?.instanceId,
      'W05: the fourth Host reused the third instance identity')
    const clientDResult = await scene.startC1Client('history client D', {
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    })
    clientB = clientDResult.client
    const appendedAnswer = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId: sentinelId, query: 'hsp-sentinel-', limit: 25,
    }, 'host history search W05 appended'), 'W05 appended')
    assert(appendedAnswer.items.length === 3,
      `W05: the changed cold sentinel returned ${JSON.stringify(appendedAnswer.items)}`)
    assert(JSON.stringify(appendedAnswer.items.map(item => item.preview).sort())
      === JSON.stringify([...sentinelTexts, appendedText].sort()),
    'W05: the rebuilt sentinel lost an accepted occurrence')
    const stableTarget = assertReady(await searchSettled(clientB, requestPath, {
      scope: 'session', sessionId, query: unique, limit: 25,
    }, 'host history search W05 stable target'), 'W05 stable target')
    assert(stableTarget.items.length === 3, 'W05: an unrelated stable source was not reused')
    const countersD = await waitForBootstrapCounters(logD, 'W05 host')
    assert(Number(countersD.sourceProofHit) >= 2,
      `W05: unchanged cold sources were not reused: ${JSON.stringify(countersD)}`)
    assert(Number(countersD.sourceProofMinted) === 1,
      `W05: the one changed source minted ${String(countersD.sourceProofMinted)} proofs`)
    assert(Number(countersD.directPersistenceOpenCalls) === 1,
      `W05: only the changed source may open: ${JSON.stringify(countersD)}`)
    assert(Number(countersD.directPersistenceStatCalls) === 1,
      `W05: only the changed source may stat: ${JSON.stringify(countersD)}`)
    assert(Number(countersD.directPersistenceReadCalls) >= 1,
      'W05: the changed source was not read')
    assert(Number(countersD.sourceProofMiss) >= 1,
      'W05: the changed revision did not miss its durable proof')
    // Complete D Owner witness: every ordered semantic row + exact full text.
    // This is the comparison witness for the independent fresh-v3 rebuild.
    const recoveredItems = await readAllHistoryItems(clientB, requestPath, {
      scope: 'all', query: '', limit: 7,
    }, 'W05 recovery witness')
    assert(recoveredItems.length >= 3, `W05: recovery witness has ${String(recoveredItems.length)} rows`)
    const recoveredText = new Map()
    for (const item of recoveredItems) {
      recoveredText.set(`${item.sessionId}/${item.messageId}`,
        await readFullText(clientB, requestPath, item, 'W05 recovery witness text'))
    }
    await scene.exitC1Client(clientB, 'history client D exit')
    clientB = undefined
    await scene.stopC1Host(host)
    host = undefined
    await scene.awaitSceneSeatFree()

    // ── W02c: real working-directory/change H1→H2 on the same Host. ───────
    const cwdProof = join(workDir, 'host-history-search-cwd-proof.jsonl')
    writeFileSync(cwdProof, '', { mode: 0o600 })
    // The Host Workspace resolution realpaths a proposed directory (macOS
    // `/var` -> `/private/var`), so the smoke addresses the SAME canonical
    // spellings the durable events will carry.
    mkdirSync(join(workDir, 'history-cwd-one'), { recursive: true, mode: 0o700 })
    mkdirSync(join(workDir, 'history-cwd-two'), { recursive: true, mode: 0o700 })
    const cwdOne = realpathSync(join(workDir, 'history-cwd-one'))
    const cwdTwo = realpathSync(join(workDir, 'history-cwd-two'))
    // ── S01 oracle: independent fresh-v3 cold rebuild before any new input. ─
    // D is stopped and the seat free. Move the EXACT active v3 set aside, start
    // the existing W02c Host against an absent derived store, and compare its
    // complete Owner pages + readText with D's witness BEFORE opening a Session.
    const historyDir = join(context.installation.profileDir, '.dsh-pi-tui', 'history-search')
    const backupDir = join(historyDir, `.oracle-v3-${String(process.pid)}-${Date.now().toString(36)}`)
    mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    chmodSync(backupDir, 0o700)
    let movedFiles = 0
    for (const suffix of ['', '-wal', '-shm']) {
      const file = join(historyDir, `v3.sqlite${suffix}`)
      if (!existsSync(file)) continue
      renameSync(file, join(backupDir, `v3.sqlite${suffix}`))
      movedFiles += 1
    }
    assert(movedFiles >= 1, 'S01 oracle: the active v3 set was not moved')
    assert(!existsSync(join(historyDir, 'v3.sqlite')), 'S01 oracle: the fresh v3 path is still present')
    const oracleLog = join(workDir, 'history-search-host-oracle.log')
    const cwdHost = await scene.startC1Host('history-search', 'history cwd host', {
      HISTORY_SEARCH_EXTRA_PROOF: cwdProof,
      HISTORY_SEARCH_CWD_TARGET: cwdTwo,
      DSH_PI_TUI_LOG: oracleLog,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    host = cwdHost.host
    const cwdClientResult = await scene.startC1Client('history cwd client', {
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    }, { cwd: cwdOne })
    const cwdClient = cwdClientResult.client
    const oracleItems = await readAllHistoryItems(cwdClient, requestPath, {
      scope: 'all', query: '', limit: 7,
    }, 'S01 oracle')
    assert(JSON.stringify(oracleItems.map(historySemantic)) === JSON.stringify(recoveredItems.map(historySemantic)),
      'S01 oracle: the fresh cold rebuild is not semantically equal to D')
    for (const item of oracleItems) {
      assert(await readFullText(cwdClient, requestPath, item, 'S01 oracle text')
        === recoveredText.get(`${item.sessionId}/${item.messageId}`),
      `S01 oracle: readText differs for ${item.sessionId}/${item.messageId}`)
    }
    const countersOracle = await waitForBootstrapCounters(oracleLog, 'S01 oracle host')
    assert(Number(countersOracle.sourceProofHit) === 0,
      `S01 oracle: a fresh v3 reused a proof: ${JSON.stringify(countersOracle)}`)
    assert(Number(countersOracle.sourceProofMinted) >= 3,
      `S01 oracle: the fresh cold rebuild minted ${String(countersOracle.sourceProofMinted)} proofs`)
    assert(Number(countersOracle.directPersistenceOpenCalls) >= 3,
      'S01 oracle: the fresh rebuild did not read the official sources')
    trace('host-history-search/pr3a-oracle', {
      movedFiles,
      rows: oracleItems.length,
      hits: Number(countersOracle.sourceProofHit),
      minted: Number(countersOracle.sourceProofMinted),
      opens: Number(countersOracle.directPersistenceOpenCalls),
      backupDir,
    })
    writeFileSync(join(workDir, 'history-search-oracle-facts.json'), `${JSON.stringify({
      movedFiles,
      backupDir,
      oraclePid: cwdClientResult.ready.pid,
      recovered: recoveredItems.map(historySemantic),
      oracle: oracleItems.map(historySemantic),
      recoveredTextLengths: Object.fromEntries([...recoveredText].map(([key, text]) => [key, text.length])),
      oracleTextLengths: Object.fromEntries(oracleItems.map(item => [`${item.sessionId}/${item.messageId}`, item.contentLength])),
      counters: countersOracle,
    }, null, 2)}\n`, { mode: 0o600 })
    const cwdSession = await scene.openC1Session(cwdClient, 'hsp-cwd-one', 'history cwd first prompt')
    const cwdHeader = await waitForHostSessionHeader(dshHome, cwdSession, 'history cwd durable header')
    await waitForHostSessionEvent(dshHome, cwdSession, event => event.type === 'turn/end', 'W02c first turn settled')
    assert(cwdHeader.cwd === cwdOne, `W02c: initial cwd ${JSON.stringify(cwdHeader.cwd)} != ${cwdOne}`)
    await submitPrompt(cwdClient, 'hsp-cwd-switch')
    await waitForAcceptedMessage(dshHome, cwdSession, 'hsp-cwd-switch', 'W02c cwd switch accepted')
    await waitForExtraProof(cwdProof, 'cwd-set', 'W02c official workingDirectory.set')
    const beforeSecond = (hostSessionEvents(dshHome, cwdSession) ?? []).length
    await submitPrompt(cwdClient, 'hsp-cwd-two')
    await waitForAcceptedMessage(dshHome, cwdSession, 'hsp-cwd-two', 'W02c cwd second accepted')
    await waitForHostSessionEventAfter(dshHome, cwdSession, beforeSecond, event => event.type === 'turn/end', 'W02c second turn settled')
    const cwdAll = assertReady(await searchSettled(cwdClient, requestPath, {
      scope: 'session', sessionId: cwdSession, query: 'hsp-cwd-', limit: 25,
    }, 'host history search W02c cwd session'), 'W02c cwd session')
    assert(cwdAll.items.length === 3, `W02c: expected three cwd occurrences (H1 prompt, H1 switch marker, H2 prompt), got ${JSON.stringify(cwdAll.items)}`)
    const cwdH1 = assertReady(await searchSettled(cwdClient, requestPath, {
      scope: 'directory', cwd: cwdOne, query: 'hsp-cwd-', limit: 25,
    }, 'host history search W02c cwd H1'), 'W02c cwd H1')
    const cwdH2 = assertReady(await searchSettled(cwdClient, requestPath, {
      scope: 'directory', cwd: cwdTwo, query: 'hsp-cwd-', limit: 25,
    }, 'host history search W02c cwd H2'), 'W02c cwd H2')
    assert(cwdH1.items.length === 2 && cwdH1.items.some(item => item.preview === 'hsp-cwd-one') && cwdH1.items.some(item => item.preview === 'hsp-cwd-switch'), `W02c H1: ${JSON.stringify(cwdH1.items)}`)
    assert(cwdH2.items.length === 1 && cwdH2.items[0].preview === 'hsp-cwd-two', `W02c H2: ${JSON.stringify(cwdH2.items)}`)

    // ── W02d: real /fork child inherits no new occurrence for the parent prefix. ──
    const forkBoundary = cwdClient.records.length
    cwdClient.send('/fork\r')
    const childStatus = await cwdClient.waitFor(record => cwdClient.records.indexOf(record) >= forkBoundary
      && record.m4b2s === 'surface-status' && record.sessionOpen === true
      && typeof record.openSessionId === 'string' && record.openSessionId !== cwdSession,
    'W02d Client adopted forked child', 120_000)
    const forkSession = childStatus.openSessionId
    assert(typeof forkSession === 'string' && forkSession !== cwdSession, 'W02d: /fork did not open a child')
    const childPromptText = 'hsp-fork-child-admission'
    await submitPrompt(cwdClient, childPromptText)
    await waitForAcceptedMessage(dshHome, forkSession, childPromptText, 'W02d child accepted message')
    const forkChild = assertReady(await searchSettled(cwdClient, requestPath, {
      scope: 'session', sessionId: forkSession, query: childPromptText, limit: 25,
    }, 'host history search W02d fork child'), 'W02d fork child')
    assert(forkChild.items.length === 1, `W02d: fork child occurrence ${JSON.stringify(forkChild.items)}`)
    const forkParent = assertReady(await searchSettled(cwdClient, requestPath, {
      scope: 'session', sessionId: cwdSession, query: 'hsp-cwd-', limit: 25,
    }, 'host history search W02d fork parent'), 'W02d fork parent')
    assert(forkParent.items.length === 3, `W02d: fork inherited prefix inflated parent occurrences: ${JSON.stringify(forkParent.items)}`)
    // The fork child's recall window carries ONLY its own post-cut input: the
    // inherited parent prefix is never a fork occurrence.
    const forkRecall = await recallSettled(cwdClient, requestPath, forkSession, 'host history W02d fork recall')
    assert(forkRecall.sessionId === forkSession, 'W02d: fork recall addressed another Session')
    assert(forkRecall.items.length === 1 && forkRecall.items[0].text === childPromptText,
      `W02d: fork recall must carry exactly its own input: ${JSON.stringify(forkRecall.items)}`)

    // Stop the cwd/fork Host before the long-turn Host: the profile owns ONE Host seat.
    await scene.exitC1Client(cwdClient, 'history cwd client exit')
    await scene.stopC1Host(cwdHost.host)
    await scene.awaitSceneSeatFree()

    // ── W02e: real official queue edit/remove on a held Turn. ──────────────
    const queueProof = join(workDir, 'host-history-search-queue-proof.jsonl')
    const queueBarrier = join(workDir, 'host-history-search-queue-release')
    writeFileSync(queueProof, '', { mode: 0o600 })
    const queueHost = await scene.startC1Host('long-turn', 'history queue host', {
      C1_HOLD_LONG_TURN: queueBarrier,
      HISTORY_SEARCH_EXTRA_PROOF: queueProof,
    })
    host = queueHost.host
    const queueClientResult = await scene.startC1Client('history queue client', {
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    })
    const queueClient = queueClientResult.client
    const queueSession = await scene.openC1Session(queueClient, 'hsp-queue-seed', 'history queue seed')
    await waitForC1WorkEvent(queueHost.workRoot,
      event => event.kind === 'long-turn-held' && event.sessionId === queueSession, 'W02e held Turn')
    queueClient.send('hsp-queue-target\r')
    await waitForExtraProof(queueProof, 'queue-removed', 'W02e official updateQueue edit+remove')
    const queueAnswer = assertReady(await searchSettled(queueClient, requestPath, {
      scope: 'session', sessionId: queueSession, query: 'hsp-queue-target', limit: 25,
    }, 'host history search W02e queue original'), 'W02e queue original')
    assert(queueAnswer.items.length === 1 && queueAnswer.items[0].preview === 'hsp-queue-target',
      `W02e: queue edit/remove changed the accepted occurrence: ${JSON.stringify(queueAnswer.items)}`)
    const editedAnswer = assertReady(await searchSettled(queueClient, requestPath, {
      scope: 'session', sessionId: queueSession, query: 'hsp-queue-edited', limit: 25,
    }, 'host history search W02e queue edited'), 'W02e queue edited')
    assert(editedAnswer.items.length === 0, 'W02e: the edited body became a second occurrence')
    queueClient.send('hsp-queue-steer\r')
    const steerProof = await waitForExtraProof(queueProof, 'queue-steered', 'W02e official updateQueue steer')
    await waitForHostSessionEvent(dshHome, queueSession,
      event => event.type === 'agent/inbox/spliced' && event.data?.target === 'next-step'
        && Array.isArray(event.data.inserted) && event.data.inserted.some(message => message?.id === steerProof.itemId),
      'W02e official steer state')
    // W02d's fork child is now a COLD source after the Host restart: prove its
    // own accepted row survives and the inherited parent prefix remains cut.
    const coldForkOwn = assertReady(await searchSettled(queueClient, requestPath, {
      scope: 'session', sessionId: forkSession, query: childPromptText, limit: 25,
    }, 'host history search W02e cold fork own'), 'W02e cold fork own')
    assert(coldForkOwn.items.length === 1 && coldForkOwn.items[0].preview === childPromptText,
      `W02e: cold fork own row is not exactly one: ${JSON.stringify(coldForkOwn.items)}`)
    const coldForkInherited = assertReady(await searchSettled(queueClient, requestPath, {
      scope: 'session', sessionId: forkSession, query: 'hsp-cwd-', limit: 25,
    }, 'host history search W02e cold fork inherited cut'), 'W02e cold fork inherited cut')
    assert(coldForkInherited.items.length === 0,
      `W02e: cold fork inherited prefix leaked ${String(coldForkInherited.items.length)} rows`)
    const coldForkParent = assertReady(await searchSettled(queueClient, requestPath, {
      scope: 'session', sessionId: cwdSession, query: 'hsp-cwd-', limit: 25,
    }, 'host history search W02e cold fork parent'), 'W02e cold fork parent')
    assert(coldForkParent.items.length === 3,
      `W02e: cold fork changed the parent count: ${JSON.stringify(coldForkParent.items)}`)

    const steerAnswer = assertReady(await searchSettled(queueClient, requestPath, {
      scope: 'session', sessionId: queueSession, query: 'hsp-queue-steer', limit: 25,
    }, 'host history search W02e queue steer'), 'W02e queue steer')
    assert(steerAnswer.items.length === 1 && steerAnswer.items[0].preview === 'hsp-queue-steer',
      `W02e: the steered occurrence is not exactly one original: ${JSON.stringify(steerAnswer.items)}`)
    const beforeRelease = (hostSessionEvents(dshHome, queueSession) ?? []).length
    writeFileSync(queueBarrier, 'release\n', { mode: 0o600 })
    await waitForHostSessionEventAfter(dshHome, queueSession, beforeRelease,
      event => event.type === 'user/message' && textOfMessage(event.data) === 'hsp-queue-steer',
      'W02e steered message claimed after release', 120_000)
    await waitForC1WorkEvent(queueHost.workRoot,
      event => event.kind === 'long-turn-released' && event.sessionId === queueSession, 'W02e released Turn')
    await scene.exitC1Client(queueClient, 'history queue client exit')
    await scene.stopC1Host(queueHost.host)
    await scene.awaitSceneSeatFree()
    host = undefined

    // W02f: the cold fork rebuilt by W02e must now hit its committed proof on a
    // DISTINCT Host restart, with zero official body reads for the fork source.
    const forkProofBefore = sourceProofOf(context.installation.profileDir, forkSession)
    assert(forkProofBefore !== undefined, 'W02f: the cold fork has no committed proof before restart')
    const forkRestartLog = join(workDir, 'host-history-search-fork-restart.log')
    const forkRestart = await scene.startC1Host('history-search', 'history fork restart host', {
      DSH_PI_TUI_LOG: forkRestartLog,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    const forkRestartClientResult = await scene.startC1Client('history fork restart client', {
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    })
    const forkRestartClient = forkRestartClientResult.client
    const forkRestartOwn = assertReady(await searchSettled(forkRestartClient, requestPath, {
      scope: 'session', sessionId: forkSession, query: childPromptText, limit: 25,
    }, 'host history search W02f fork restart own'), 'W02f fork restart own')
    assert(forkRestartOwn.items.length === 1 && forkRestartOwn.items[0].preview === childPromptText,
      `W02f: cold-fork proof hit own row: ${JSON.stringify(forkRestartOwn.items)}`)
    const forkRestartInherited = assertReady(await searchSettled(forkRestartClient, requestPath, {
      scope: 'session', sessionId: forkSession, query: 'hsp-cwd-', limit: 25,
    }, 'host history search W02f fork restart inherited'), 'W02f fork restart inherited')
    assert(forkRestartInherited.items.length === 0,
      `W02f: cold-fork proof hit inherited prefix leaked ${String(forkRestartInherited.items.length)} rows`)
    const forkRestartCounters = await waitForBootstrapCounters(forkRestartLog, 'W02f fork restart')
    assert(Number(forkRestartCounters.sourceProofHit) >= 5,
      `W02f: the restart did not prove the unchanged sources: ${JSON.stringify(forkRestartCounters)}`)
    assert(Number(forkRestartCounters.directPersistenceOpenCalls) <= 1,
      `W02f: more than one cold source opened: ${JSON.stringify(forkRestartCounters)}`)
    const forkProofAfter = sourceProofOf(context.installation.profileDir, forkSession)
    assert(forkProofAfter !== undefined
      && forkProofAfter.source_revision === forkProofBefore.source_revision
      && forkProofAfter.checkpoint_hash === forkProofBefore.checkpoint_hash,
    `W02f: the fork proof changed across the restart: ${JSON.stringify({ forkProofBefore, forkProofAfter })}`)
    await scene.exitC1Client(forkRestartClient, 'history fork restart client exit')
    await scene.stopC1Host(forkRestart.host)
    await scene.awaitSceneSeatFree()
    host = undefined

    // ── W04b: after the Host process restarts, ONE fresh Client attaches to A
    // and its REAL editor ↑ proves the complete ordered Host seed. The SAME
    // Client then publishes B (submit + non-adjacent duplicate), publishes A
    // again, and each scope's complete browse is checked against its own
    // official occurrences. The Host stays the same process throughout.
    const logE = join(workDir, 'host-history-search-recall-editor.log')
    const recallHost = await scene.startC1Host('history-search', 'history recall host', {
      DSH_PI_TUI_LOG: logE,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    host = recallHost.host
    const targetTexts = acceptedTextsOf(dshHome, sessionId)
    const expectedA = visibleRecall(targetTexts)
    assert(expectedA.length >= 1, 'W04b: A has no accepted recall window')
    const recallClientResult = await scene.startC1Client('history recall client', {
      SPLIT_PROCESS_CLIENT_SESSION: sessionId,
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    })
    const recallClient = recallClientResult.client
    await recallClient.waitForScreen(sessionId, 'W04b fresh Client mounted A', 120_000)
    await waitForComposerDraft(recallClient, '', 'W04b fresh A editor starts empty', 120_000)
    const idsABefore = acceptedIdsOf(dshHome, sessionId)
    await assertRecallBrowse(recallClient, expectedA, 'W04b A complete seed')
    assert(JSON.stringify(acceptedIdsOf(dshHome, sessionId)) === JSON.stringify(idsABefore),
      'W04b: browsing A never submits an occurrence')
    await clearRecallComposer(recallClient, 'W04b A browse cleared')

    // Same Client → B. The initial Host seed is proven by its expected newest
    // row, then one real B submission creates a NON-ADJACENT duplicate marker.
    await resumeRecallSession(recallClient, sentinelId, appendedText, 'W04b switch to B')
    const expectedBSeed = visibleRecall([...sentinelTexts, appendedText])
    await assertRecallBrowse(recallClient, expectedBSeed, 'W04b B complete seed')
    await clearRecallComposer(recallClient, 'W04b B seed browse cleared')
    const bIdsBeforeSubmit = acceptedIdsOf(dshHome, sentinelId)
    const bAlphaBefore = acceptedTextsOf(dshHome, sentinelId).filter(text => text === sentinelTexts[0]).length
    recallClient.send(`${sentinelTexts[0]}\r`)
    const bSubmitDeadline = Date.now() + 120_000
    while (acceptedTextsOf(dshHome, sentinelId).filter(text => text === sentinelTexts[0]).length
      < bAlphaBefore + 1 && Date.now() < bSubmitDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert(acceptedTextsOf(dshHome, sentinelId).filter(text => text === sentinelTexts[0]).length === bAlphaBefore + 1,
      'W04b: the B submit created exactly one official occurrence')
    const expectedB = visibleRecall([...sentinelTexts, appendedText, sentinelTexts[0]])
    assert(expectedB[0] === sentinelTexts[0], 'W04b: the newest B row is the local original')
    assert(expectedB.at(-1) === sentinelTexts[0],
      'W04b: the B window keeps the non-adjacent older duplicate at its oldest end')
    const bIdsBeforeBrowse = acceptedIdsOf(dshHome, sentinelId)
    await assertRecallBrowse(recallClient, expectedB, 'W04b B complete window')
    assert(JSON.stringify(acceptedIdsOf(dshHome, sentinelId)) === JSON.stringify(bIdsBeforeBrowse),
      'W04b: the recalled submit is the only new B occurrence, never added by browse')
    assert(acceptedIdsOf(dshHome, sentinelId).length > bIdsBeforeSubmit.length)
    await clearRecallComposer(recallClient, 'W04b B window cleared')

    // Same Client → A again: the A window is exactly the original ordered set;
    // no B row appears at any browsed position.
    await resumeRecallSession(recallClient, sessionId, targetTexts[0], 'W04b switch back to A')
    const idsABackBefore = acceptedIdsOf(dshHome, sessionId)
    await assertRecallBrowse(recallClient, expectedA, 'W04b A complete window again')
    assert(JSON.stringify(acceptedIdsOf(dshHome, sessionId)) === JSON.stringify(idsABackBefore),
      'W04b: returning to A browses only, never submits')
    await clearRecallComposer(recallClient, 'W04b A window cleared before exit')
    await scene.exitC1Client(recallClient, 'history recall client exit')
    await scene.stopC1Host(recallHost.host)
    await scene.awaitSceneSeatFree()
    host = undefined

    // ── RBS-H6: a real blank Session borrows only its Host directory. ────────
    // W01–W04 intentionally exercise damaged/legacy sources. H6 uses a fresh
    // official Session home and temporarily parks the profile-local derived
    // store, so neither old sources nor H6's rebuild can contaminate the other.
    // The canonical installed profile remains shared for runtime resolution.
    const h6Home = join(workDir, 'history-h6-home')
    mkdirSync(join(h6Home, 'profiles'), { recursive: true, mode: 0o700 })
    symlinkSync(context.installation.profileDir, join(h6Home, 'profiles', 'pi-tui'), 'dir')
    const h6DerivedDir = join(context.installation.profileDir, '.dsh-pi-tui')
    const h6DerivedBackup = join(workDir, 'history-h6-derived-backup')
    renameSync(h6DerivedDir, h6DerivedBackup)
    dshHome = h6Home
    const logF = join(workDir, 'history-search-blank-directory.log')
    const h6Tag = `h6-${String(process.pid)}-${Date.now().toString(36)}`
    mkdirSync(join(workDir, 'history-h6-d'), { recursive: true, mode: 0o700 })
    mkdirSync(join(workDir, 'history-h6-e'), { recursive: true, mode: 0o700 })
    const directoryD = realpathSync(join(workDir, 'history-h6-d'))
    const directoryE = realpathSync(join(workDir, 'history-h6-e'))
    const dOlderText = `hsp-h6-d-older-${h6Tag}`
    const dNewestText = `hsp-h6-d-newest-${h6Tag}`
    const eText = `hsp-h6-e-distinct-${h6Tag}`
    const ownText = `hsp-h6-n-own-${h6Tag}`
    const priorDraft = `hsp-h6-prior-${h6Tag}-tail`
    let h6Host = await scene.startC1Host('history-search', 'history blank-directory host', {
      DSH_HOME: h6Home,
      DSH_PI_TUI_LOG: logF,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })

    const dPeerResult = await scene.startC1Client('history H6 D peer', {
      DSH_HOME: h6Home,
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    }, { cwd: directoryD })
    const dPeer = dPeerResult.client
    const dSession = await scene.openC1Session(dPeer, dOlderText, 'history H6 D older peer input')
    const dOlder = await waitForAcceptedMessage(dshHome, dSession, dOlderText, 'history H6 D older accepted')
    await waitForHostSessionEvent(dshHome, dSession, event => event.type === 'turn/end', 'history H6 D older Turn settled')
    await submitPrompt(dPeer, dNewestText)
    const dNewest = await waitForAcceptedMessage(dshHome, dSession, dNewestText, 'history H6 D newest accepted')
    const dNewestEventIndex = (hostSessionEvents(dshHome, dSession) ?? []).findIndex(event =>
      event.type === 'agent/inbox/spliced'
      && Array.isArray(event.data?.inserted)
      && event.data.inserted.some(message => message?.id === dNewest.message.id))
    assert(dNewestEventIndex >= 0, 'history H6 D newest accepted event index was not found')
    await waitForHostSessionEventAfter(dshHome, dSession, dNewestEventIndex,
      event => event.type === 'turn/end', 'history H6 D newest Turn settled')
    const dHeader = await waitForHostSessionHeader(dshHome, dSession, 'history H6 D peer header')
    assert(dHeader.cwd === directoryD, `history H6 D peer header cwd digest ${sha256(String(dHeader.cwd))} != expected ${sha256(String(directoryD))}`)

    const ePeerResult = await scene.startC1Client('history H6 E peer', {
      DSH_HOME: h6Home,
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    }, { cwd: directoryE })
    const ePeer = ePeerResult.client
    const eSession = await scene.openC1Session(ePeer, eText, 'history H6 E peer input')
    const eAccepted = await waitForAcceptedMessage(dshHome, eSession, eText, 'history H6 E accepted')
    await waitForHostSessionEvent(dshHome, eSession, event => event.type === 'turn/end', 'history H6 E peer Turn settled')
    const eHeader = await waitForHostSessionHeader(dshHome, eSession, 'history H6 E peer header')
    assert(eHeader.cwd === directoryE, `history H6 E peer header cwd digest ${sha256(String(eHeader.cwd))} != expected ${sha256(String(directoryE))}`)
    const dEligibility = await blankDirectoryRecallSettled(dPeer, requestPath, {
      sessionId: dSession, cwd: directoryD,
    }, 'history H6 D nonblank authority settled')
    assert(dEligibility.kind === 'not-eligible',
      `history H6 D: accepted peer was not authoritatively nonblank: ${JSON.stringify(blankWitnessEvidence(dEligibility))}`)
    await scene.exitC1Client(dPeer, 'history H6 D peer exit')
    await scene.exitC1Client(ePeer, 'history H6 E peer exit')

    const expectedD = [
      { sessionId: dSession, messageId: dOlder.message.id, firstEventSeq: dOlder.event.seq, text: dOlderText },
      { sessionId: dSession, messageId: dNewest.message.id, firstEventSeq: dNewest.event.seq, text: dNewestText },
    ].reverse()
    const nClientResult = await scene.startC1Client('history H6 blank N', {
      DSH_HOME: h6Home,
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    }, { cwd: directoryD })
    let nClient = nClientResult.client
    assert(nClientResult.ready.sessionOpen === false, 'history H6 N: Client did not start sessionless')
    await waitForComposerDraft(nClient, '', 'history H6 N sessionless composer', 120_000)
    const nSession = await openBlankSession(nClient, 'history H6 N /new', undefined)
    const nInitial = await assertBlankSessionPersistence(dshHome, nSession, directoryD, 'history H6 N initial')

    // A real cold resume materializes the header-only Session in the Host's
    // authoritative corpus before the Client seed starts. This is the same
    // ordinary public Session id created above, not a synthetic blank fixture.
    await scene.exitC1Client(nClient, 'history H6 N initial Client exit')
    await scene.stopC1Host(h6Host.host)
    h6Host = await scene.startC1Host('history-search', 'history blank-directory resumed host', {
      DSH_HOME: h6Home,
      DSH_PI_TUI_LOG: logF,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    host = h6Host
    const resumedN = await scene.startC1Client('history H6 blank N cold resume', {
      DSH_HOME: h6Home,
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    }, { cwd: directoryD })
    nClient = resumedN.client
    nClient.send(`/resume ${nSession}\r`)
    await nClient.waitForScreen(nSession, 'history H6 N cold resume header', 120_000)
    await clearResumeDraft(nClient, 'history H6 N cold resume draft')
    await waitForComposerDraft(nClient, '', 'history H6 N cold resume composer', 120_000)
    const nWitness = await blankDirectoryRecallSettled(nClient, requestPath, {
      sessionId: nSession, cwd: directoryD,
    }, 'history H6 N qualified directory witness')
    assert(nWitness.kind === 'ready' && nWitness.sessionId === nSession && nWitness.cwd === directoryD,
      `history H6 N: witness did not qualify the exact blank scope: ${JSON.stringify(blankWitnessEvidence(nWitness))}`)
    assert(JSON.stringify(nWitness.items.map(blankRecallIdentity)) === JSON.stringify(expectedD.map(blankRecallIdentity)),
      `history H6 N: directory witness changed order/identity or included E: ${JSON.stringify({ expectedD, actual: nWitness.items })}`)
    await scene.exitC1Client(nClient, 'history H6 N coverage Client exit')
    const nFinal = await scene.startC1Client('history H6 blank N final resume', {
      DSH_HOME: h6Home,
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    }, { cwd: directoryD })
    nClient = nFinal.client
    nClient.send(`/resume ${nSession}\r`)
    await nClient.waitForScreen(nSession, 'history H6 N final resume header', 120_000)
    await clearResumeDraft(nClient, 'history H6 N final resume draft')
    await waitForComposerDraft(nClient, '', 'history H6 N final resume composer', 120_000)
    await nClient.waitForScreen('↑↓ Directory history', 'history H6 N borrowed cue', 120_000)
    const nEditableFrame = ptyFrameWitness(nClient, await nClient.viewport(), ['↑↓ Directory history'])
    const nDirectoryResult = await restoreHistoryScope({
      client: nClient, dshHome, sessionId: nSession, scope: '[Current Directory]',
      target: dNewestText, forbidden: [eText], label: 'history H6 N default Directory restore',
    })
    const nDirectoryFrame = nDirectoryResult.frame
    assert(nDirectoryFrame.join('\n').includes(dOlderText),
      'history H6 N: Directory results omitted the older D occurrence')
    const nDirectoryFrameWitness = ptyFrameWitness(nClient, nDirectoryFrame, [
      'Input History', '[Current Directory]', 'Results ·', dOlderText, dNewestText,
      'Copy All [Alt+C]', 'Use Selected [Enter]',
    ], nDirectoryResult.capturedAt)
    const nAfterRestore = sessionHistoryCounts(dshHome, nSession)
    assert(nAfterRestore.accepted === 0 && nAfterRestore.turnStarts === 0,
      `history H6 N: Ctrl+R restore changed persisted blank state: ${JSON.stringify(nAfterRestore)}`)

    nClient.send('\x15')
    await waitForComposerDraft(nClient, '', 'history H6 N restored draft cleared', 30_000)
    await nClient.waitForScreen('↑↓ Directory history', 'history H6 N cue after restore clear', 30_000)
    nClient.send(priorDraft)
    await waitForComposerDraft(nClient, priorDraft, 'history H6 N prior draft', 30_000)

    // Preserve the existing editor browse contract: Home establishes the
    // browse-entry caret, then ↑ recalls and ↓ restores that exact bookmark.
    nClient.send('\x1b[H')
    nClient.send('\x1b[A')
    await waitForComposerDraft(nClient, dNewestText, 'history H6 N ↑ recalls newest D', 30_000)
    nClient.send('\x1b[B')
    await waitForComposerDraft(nClient, priorDraft, 'history H6 N ↓ restores prior draft', 30_000)
    nClient.send('X')
    await waitForComposerDraft(nClient, `X${priorDraft}`, 'history H6 N ↓ restores browse-entry caret', 30_000)
    const nAfterBrowse = sessionHistoryCounts(dshHome, nSession)
    assert(nAfterBrowse.accepted === 0 && nAfterBrowse.turnStarts === 0,
      `history H6 N: arrow browsing submitted or started a Turn: ${JSON.stringify(nAfterBrowse)}`)
    nClient.send('\x1b[F')
    nClient.send('\x15')
    await waitForComposerDraft(nClient, '', 'history H6 N browse draft cleared', 30_000)
    await nClient.waitForScreen('↑↓ Directory history', 'history H6 N cue before first submit', 30_000)

    await submitPrompt(nClient, ownText)
    const nOwn = await waitForAcceptedMessage(dshHome, nSession, ownText, 'history H6 N first durable acceptance')
    await waitForHostSessionEvent(dshHome, nSession, event => event.type === 'turn/start', 'history H6 N first Turn started')
    const nAfterAcceptance = sessionHistoryCounts(dshHome, nSession)
    assert(nAfterAcceptance.accepted === 1 && nAfterAcceptance.turnStarts === 1,
      `history H6 N: first ordinary input did not create exactly one accepted occurrence/Turn: ${JSON.stringify(nAfterAcceptance)}`)
    const nAfterWitness = await blankDirectoryRecallSettled(nClient, requestPath, {
      sessionId: nSession, cwd: directoryD,
    }, 'history H6 N accepted witness')
    assert(nAfterWitness.kind === 'not-eligible',
      `history H6 N: accepted Session still qualified for borrowing: ${JSON.stringify(nAfterWitness)}`)
    await nClient.waitForScreenGone('↑↓ Directory history', 'history H6 N borrowed cue revoked', 30_000)
    const nSessionResult = await restoreHistoryScope({
      client: nClient, dshHome, sessionId: nSession, scope: '[Current Session]',
      target: ownText, forbidden: [dOlderText, dNewestText, eText], label: 'history H6 N Session-only Ctrl+R',
    })
    const nSessionFrame = nSessionResult.frame
    const nSessionFrameWitness = ptyFrameWitness(nClient, nSessionFrame, [
      'Input History', '[Current Session]', 'Results ·', ownText,
      'Copy All [Alt+C]', 'Use Selected [Enter]',
    ], nSessionResult.capturedAt)
    nClient.send('\x15')
    await waitForComposerDraft(nClient, '', 'history H6 N Session draft cleared', 30_000)
    nClient.send('\x1b[A')
    await waitForComposerDraft(nClient, ownText, 'history H6 N ↑ recalls own input', 30_000)
    nClient.send('\x1b[A')
    await waitForComposerDraft(nClient, ownText, 'history H6 N ↑ clamps at own boundary', 30_000)
    await clearRecallComposer(nClient, 'history H6 N own browse cleared')
    await waitForHostSessionEvent(dshHome, nSession, event => event.type === 'turn/end', 'history H6 N first Turn settled')

    // /new from the now-started N must publish a different actual blank owner,
    // re-prove D, and borrow D (including N's own accepted row) without E.
    const mSession = await openBlankSession(nClient, 'history H6 /new from started N', nSession)
    const mInitial = await assertBlankSessionPersistence(dshHome, mSession, directoryD, 'history H6 M initial')
    const nOwnIdentity = {
      sessionId: nSession,
      messageId: nOwn.message.id,
      firstEventSeq: nOwn.event.seq,
      text: ownText,
    }
    const expectedM = [nOwnIdentity, ...expectedD]
    const mWitness = await blankDirectoryRecallSettled(nClient, requestPath, {
      sessionId: mSession, cwd: directoryD,
    }, 'history H6 M directory witness')
    assert(mWitness.kind === 'ready' && mWitness.sessionId === mSession && mWitness.cwd === directoryD,
      `history H6 M: /new did not publish a qualified blank scope: ${JSON.stringify(blankWitnessEvidence(mWitness))}`)
    assert(JSON.stringify(mWitness.items.map(blankRecallIdentity)) === JSON.stringify(expectedM.map(blankRecallIdentity)),
      `history H6 M: /new borrow changed order/identity or included E: ${JSON.stringify({ expectedM, actual: mWitness.items })}`)

    // A real cold resume of the SAME new blank owner materializes its header in
    // the authoritative corpus before the Client seed. It keeps /new as the
    // publisher while removing a fresh Session's checkpoint race from the borrow.
    await scene.exitC1Client(nClient, 'history H6 M first Client exit')
    await scene.stopC1Host(h6Host.host)
    h6Host = await scene.startC1Host('history-search', 'history blank-directory M resume host', {
      DSH_HOME: h6Home,
      DSH_PI_TUI_LOG: logF,
      DSH_PI_TUI_LOG_LEVEL: 'debug',
    })
    host = h6Host
    const mResumed = await scene.startC1Client('history H6 blank M cold resume', {
      DSH_HOME: h6Home,
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    }, { cwd: directoryD })
    nClient = mResumed.client
    nClient.send(`/resume ${mSession}\r`)
    await nClient.waitForScreen(mSession, 'history H6 M cold resume header', 120_000)
    await clearResumeDraft(nClient, 'history H6 M cold resume draft')
    await waitForComposerDraft(nClient, '', 'history H6 M cold resume composer', 120_000)
    const mCoverage = await blankDirectoryRecallSettled(nClient, requestPath, {
      sessionId: mSession, cwd: directoryD,
    }, 'history H6 M cold coverage settled')
    assert(mCoverage.kind === 'ready',
      `history H6 M: cold coverage did not settle: ${JSON.stringify(blankWitnessEvidence(mCoverage))}`)
    assert(JSON.stringify(mCoverage.items.map(blankRecallIdentity)) === JSON.stringify(expectedM.map(blankRecallIdentity)),
      `history H6 M: cold coverage lost directory identity: ${JSON.stringify({ expectedM, actual: mCoverage.items })}`)
    await scene.exitC1Client(nClient, 'history H6 M coverage Client exit')
    const mFinal = await scene.startC1Client('history H6 blank M final resume', {
      DSH_HOME: h6Home,
      SPLIT_PROCESS_CLIENT_HISTORY_SEARCH_REQUEST: requestPath,
    }, { cwd: directoryD })
    nClient = mFinal.client
    nClient.send(`/resume ${mSession}\r`)
    await nClient.waitForScreen(mSession, 'history H6 M final resume header', 120_000)
    await clearResumeDraft(nClient, 'history H6 M final resume draft')
    await waitForComposerDraft(nClient, '', 'history H6 M final resume composer', 120_000)
    await nClient.waitForScreen('↑↓ Directory history', 'history H6 M borrowed cue', 120_000)
    const mDirectoryResult = await restoreHistoryScope({
      client: nClient, dshHome, sessionId: mSession, scope: '[Current Directory]',
      target: ownText, forbidden: [eText], label: 'history H6 M default Directory restore',
    })
    const mDirectoryFrame = mDirectoryResult.frame
    assert(mDirectoryFrame.join('\n').includes(dNewestText),
      'history H6 M: /new Directory results omitted the D peer row')
    const mAfterRestore = sessionHistoryCounts(dshHome, mSession)
    assert(mAfterRestore.accepted === 0 && mAfterRestore.turnStarts === 0,
      `history H6 M: /new restore changed persisted blank state: ${JSON.stringify(mAfterRestore)}`)
    nClient.send('\x15')
    await waitForComposerDraft(nClient, '', 'history H6 M restored draft cleared', 30_000)
    await nClient.waitForScreen('↑↓ Directory history', 'history H6 M cue before arrow', 30_000)
    nClient.send('\x1b[A')
    await waitForComposerDraft(nClient, ownText, 'history H6 M ↑ recalls newest D after /new', 30_000)
    nClient.send('\x1b[B')
    await waitForComposerDraft(nClient, '', 'history H6 M ↓ restores blank draft', 30_000)
    const mAfterBrowse = sessionHistoryCounts(dshHome, mSession)
    assert(mAfterBrowse.accepted === 0 && mAfterBrowse.turnStarts === 0,
      `history H6 M: /new arrow browsing submitted or started a Turn: ${JSON.stringify(mAfterBrowse)}`)

    const eIdentity = {
      sessionId: eSession,
      messageId: eAccepted.message.id,
      firstEventSeq: eAccepted.event.seq,
      text: eText,
    }
    await scene.exitC1Client(nClient, 'history H6 blank Client exit')
    await scene.stopC1Host(h6Host.host)
    await scene.awaitSceneSeatFree()
    trace('host-history-search/rbs-h6', {
      candidateSha256: context.candidateSha256,
      hostPid: h6Host.ready.pid,
      hostInstanceId: h6Host.ready.localHost?.instanceId,
      nClientPid: nFinal.ready.pid,
      mClientPid: mFinal.ready.pid,
      directoryDDigest: sha256(directoryD),
      directoryEDigest: sha256(directoryE),
      frames: {
        blankEditable: { ...nEditableFrame, sessionId: nSession, counts: nInitial.counts },
        ctrlRDirectory: { ...nDirectoryFrameWitness, sessionId: nSession, counts: nAfterRestore },
        acceptedSession: { ...nSessionFrameWitness, sessionId: nSession, counts: nAfterAcceptance },
      },
      occurrenceIdentityDigest: sha256(JSON.stringify({ d: expectedD, e: eIdentity, n: nOwnIdentity })),
      dSession,
      dCandidates: expectedD,
      eSession,
      eCandidate: eIdentity,
      nSession,
      nInitial: nInitial.counts,
      nWitness: blankWitnessEvidence(nWitness),
      nAfterRestore,
      nAfterBrowse,
      nOwn: nOwnIdentity,
      nOwnEventType: nOwn.event.type,
      nAfterAcceptance,
      nAfterWitness: blankWitnessEvidence(nAfterWitness),
      mSession,
      mInitial: mInitial.counts,
      mWitness: blankWitnessEvidence(mWitness),
      mAfterRestore,
      mAfterBrowse,
      quiesced: true,
    })
    const canonicalDerivedDir = join(realpathSync(context.installation.profileDir), '.dsh-pi-tui')
    assert(realpathSync(h6DerivedDir) === canonicalDerivedDir,
      'history H6: refusing to remove a non-canonical generated derived store')
    rmSync(h6DerivedDir, { recursive: true })
    renameSync(h6DerivedBackup, h6DerivedDir)
    dshHome = context.dshHome

    // W06: the active derived store is v3, private and profile-local; the
    // legacy v1 file set stayed byte/mode/inode identical.
    const dbPath = join(historyDir, 'v3.sqlite')
    const dbStat = statSync(dbPath)
    const dirStat = statSync(historyDir)
    assert((dbStat.mode & 0o777) === 0o600,
      `W06: the derived index file mode is ${(dbStat.mode & 0o777).toString(8)}, expected 600`)
    assert((dirStat.mode & 0o077) === 0,
      `W06: the derived index directory mode ${(dirStat.mode & 0o777).toString(8)} is not private`)
    assertLegacyV1Untouched(legacySentinel)
    const derived = inspectDerivedHistory(context.installation.profileDir)
    assert(derived.userVersion === 3, `W06: v3 user_version is ${String(derived.userVersion)}`)
    assert(derived.sessions >= 3, `W06: v3 holds ${String(derived.sessions)} sessions`)
    assert(derived.proofs >= 3, `W06: v3 holds ${String(derived.proofs)} durable proofs`)
    trace('host-history-search/pr3a', {
      status: 'PASS',
      hostPid,
      secondHostPid: restarted.ready.pid,
      thirdHostPid: thirdHost.ready.pid,
      fourthHostPid: fourthHost.ready.pid,
      clientAPid: clientAResult.ready.pid,
      clientBPid: clientBResult.ready.pid,
      sessionId,
      sentinelId,
      emptySentinelId,
      firstMessageId: firstMessage.id,
      firstEventSeq: firstEvent.seq,
      firstEventType: firstEvent.type,
      firstEventTime: firstEvent.time,
      cwd: header.cwd,
      occurrences: 3,
      sentinelColdTexts: sentinelTexts.length + 1,
      restarted: true,
      thirdHostAllColdHits: Number(countersC.sourceProofHit),
      thirdHostOpenCalls: Number(countersC.directPersistenceOpenCalls),
      fourthHostHits: Number(countersD.sourceProofHit),
      fourthHostOpens: Number(countersD.directPersistenceOpenCalls),
      cwdChange: true,
      forkChild: true,
      coldForkOwnRows: 1,
      coldForkInheritedRows: 0,
      coldForkProofHit: true,
      coldForkProofRevision: forkProofBefore.source_revision,
      coldForkProofCheckpoint: forkProofBefore.checkpoint_hash,
      coldForkProofUnchanged: forkProofAfter?.source_revision === forkProofBefore.source_revision
        && forkProofAfter?.checkpoint_hash === forkProofBefore.checkpoint_hash,
      coldForkHitOpens: Number(forkRestartCounters.directPersistenceOpenCalls),
      queueEditRemove: true,
      queueSteer: true,
      keysetPages: true,
      staleCursor: true,
      exactTextChunks: true,
      dbPath,
      v3UserVersion: derived.userVersion,
      v3Proofs: derived.proofs,
      legacyV1Untouched: true,
      blankDirectoryBorrow: true,
      blankDirectoryRevokedAfterAcceptance: true,
      newBlankBorrowAfterStartedSession: true,
      hostLogs: [logA, logB, logC, logD],
      quiesced: true,
    })
    return { status: 'PASS' }
  } finally {
    if (clientA !== undefined) await clientA.dispose().catch(() => {})
    if (clientB !== undefined) await clientB.dispose().catch(() => {})
    await scene.dispose()
  }
}