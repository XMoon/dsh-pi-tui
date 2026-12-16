#!/usr/bin/env node
/**
 * Verify the shipped DSH preset assembly independently of any published
 * consumer bridge. Source Mode installs the supplied pinned source pack; npm
 * Mode installs the exact DSH version declared by this checkout's package.json.
 * The gate then installs the candidate dsh-pi-tui package and durable-header
 * probe, and exercises standard/chat/ptc/minimal/cordis through real Agent/Session
 * creation in tmux.
 *
 * This entry also owns every official-preset assertion: the preset catalog and
 * status checks, degradation detection and the real PTY matrix live here, not
 * in a consumer smoke that merely happens to run them.
 *
 * Usage: node scripts/official-presets-smoke.mjs [path-to-candidate.tgz]
 *        pnpm smoke:official-presets -- [path-to-candidate.tgz]
 *
 * Set OFFICIAL_PRESETS_KEEP=1 to preserve the isolated profile on failure.
 * @module official-presets-smoke
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  assertNoCompatibilityFailures,
  assertDefaultDaemon,
  stopDefaultDaemon,
  recoverDefaultDaemon,
  scopedDaemonProcesses,
  candidateArgument,
  CompatFailure,
  delay,
  distributionArgument,
  dshInvocation,
  fail,
  installPlugin,
  isolatedEnvironment,
  PNPM_COMMAND,
  readOptionalJson,
  readText,
  redact,
  redactedJson,
  resultText,
  requireExactVersion,
  resolveTarball,
  run,
  runDsh,
  runPnpmInstall,
  shellQuote,
  tail,
  TIMEOUTS,
  tmuxRunner,
  validateCandidateTarball,
  waitUntil,
  writeHeaderProbePackage,
  writeLauncher,
  writePromptQualificationPackage,
} from './lib/dsh-smoke-harness.mjs'
import {
  DEFAULT_SOURCE_CONFIG,
  loadDshDistribution,
  loadDshSourceConfig,
  npmDshVersion,
  PACKAGE_ROOT,
  validateDshSourceConfig,
} from './lib/dsh-distribution.mjs'
import { installCacheEnvironment, prepareInstallCache } from './lib/test-install-cache.mjs'
import { currentPtyScriptArgv } from './lib/pty-script.mjs'

const OFFICIAL_PRESET_IDS = ['standard', 'chat', 'ptc', 'minimal', 'cordis']
const STANDARD_PROMPT = 'official standard prompt'

function commandOutput(result) {
  return [result.stdout, result.stderr, result.error?.message]
    .filter(value => typeof value === 'string' && value.length > 0)
    .join('\n')
    .trim()
}

function optionValue(args, option) {
  const index = args.indexOf(option)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${option} requires a value`)
  return value
}

/** Return the single DSH version currently validated by this checkout. */
export function currentValidatedDshVersion(configPath = DEFAULT_SOURCE_CONFIG) {
  return loadDshSourceConfig(configPath).expectedVersion
}

export function sourceConfigForArgs(args, defaultConfig = DEFAULT_SOURCE_CONFIG) {
  const distributionPath = distributionArgument(args)
  const ref = optionValue(args, '--ref')
  const expectedVersion = optionValue(args, '--expected-version')
  const configPath = optionValue(args, '--config')
  if (distributionPath === undefined) {
    if (ref !== undefined || expectedVersion !== undefined || configPath !== undefined) {
      throw new Error('--ref, --expected-version, and --config require --distribution')
    }
    return undefined
  }
  const tracked = loadDshSourceConfig(configPath ?? defaultConfig)
  return validateDshSourceConfig({
    ...tracked,
    ref: ref ?? tracked.ref,
    expectedVersion: expectedVersion ?? tracked.expectedVersion,
  }, tracked.path)
}

const ANSI_OSC = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)/gu
const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/gu
const CURSOR_MARKER = /\u001b_pi:c\u0007/gu

function stripTerminalControl(text) {
  return String(text).replace(ANSI_OSC, '').replace(ANSI_CSI, '').replace(CURSOR_MARKER, '')
}

export function composerContainsExactInput(pane, expected) {
  const lines = stripTerminalControl(pane).split(/\r?\n/u)
  const rules = lines.flatMap((line, index) => /^─+$/u.test(line.trim()) ? [index] : [])
  if (rules.length < 2) return false
  return lines.slice(rules.at(-2) + 1, rules.at(-1))
    .some(line => line.trimEnd() === `❯ ${expected}`)
}

export function standardPromptAnswerVisible(pane) {
  return stripTerminalControl(pane).split(/\r?\n/u)
    .some(line => /^🐋\s+standard qualification answer\s*$/u.test(line))
}

/**
 * Read the CURRENT composer text and the Slash-completion popup painted below
 * it. The popup is the editor's own SelectList; its LABEL is the bare command
 * name (`→ new  …`, never `→ /new …`), or `No matching commands`. It is not a
 * SettingsList overlay.
 */
export function slashCompletionSnapshot(pane) {
  const text = stripTerminalControl(pane)
  const lines = text.split(/\r?\n/u)
  const rules = lines.flatMap((line, index) => /^─+$/u.test(line.trim()) ? [index] : [])
  let composerIndex = -1
  let composerInput
  if (rules.length >= 2) {
    const start = rules.at(-2)
    const end = rules.at(-1)
    for (let index = start + 1; index < end; index += 1) {
      const match = /^\s*❯\s?(.*)$/u.exec(lines[index])
      if (match !== null) {
        composerIndex = index
        composerInput = match[1].trimEnd()
      }
    }
  }
  if (composerIndex < 0) {
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^\s*❯\s?(.*)$/u.exec(lines[index])
      if (match !== null) {
        composerIndex = index
        composerInput = match[1].trimEnd()
      }
    }
  }
  if (composerIndex < 0) return { composerInput: undefined, popupVisible: false, candidates: [], noMatches: false }

  let start = composerIndex + 1
  while (start < lines.length && /^\s*[│┌┐└┘─╭╮╰╯─]+\s*$/u.test(lines[start])) start += 1
  const candidates = []
  let popupVisible = false
  let noMatches = false
  let selectedName
  let selection
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]
    // The vendored SelectList renders the selected row as `→ <label>` and an
    // unselected row as `  <label>`; the label is the bare command name.
    const selected = /^\s*→\s+(\S+)(?=\s|$)/u.exec(line)
    const unselected = /^\s{2,}([^\s()]+)(?=\s{2,}|$)/u.exec(line)
    if (selected !== null) selectedName = selected[1]
    const counter = /^\s*\((\d+)\/(\d+)\)\s*$/u.exec(line)
    if (counter !== null && selectedName !== undefined) {
      selection = { index: Number(counter[1]), total: Number(counter[2]) }
      break
    }
    if (line.includes('No matching commands')) {
      popupVisible = true
      noMatches = true
      continue
    }
    const candidate = selected ?? unselected
    if (candidate !== null) {
      candidates.push(candidate[1])
      popupVisible = true
      continue
    }
    if (popupVisible) break
    if (line.trim() !== '') break
  }
  return { composerInput, popupVisible, candidates, noMatches,
    ...(selectedName === undefined ? {} : { selectedName }),
    ...(selection === undefined ? {} : { selection }),
  }
}

/**
 * An empty slash prefix returns the full live command catalog. Unlike an
 * empty /goal frame, its actual selected row proves provider settlement.
 * SelectList exposes its selected index and total when it scrolls.
 */
export async function observeSettledSlashCatalog(tmux) {
  const deadline = Date.now() + TIMEOUTS.command
  const read = async (label, predicate) => {
    let snapshot
    await waitUntil(label, Math.max(0, deadline - Date.now()), () => {
      if (!tmux.hasSession()) return false
      snapshot = slashCompletionSnapshot(tmux.capturePane())
      return snapshot.composerInput === '/' && snapshot.selectedName !== undefined && predicate(snapshot)
    }, 'COMPAT_BOOT_FAILURE')
    return snapshot
  }
  const first = await read('settled slash catalog', () => true)
  if (first.selection === undefined) return first.candidates
  const { total } = first.selection
  const names = [first.selectedName]
  let index = first.selection.index
  // Read every selected row, waiting for its actual one-based position.
  // Down wraps at the last row; no Enter or command execution.
  while (names.length < total) {
    const nextIndex = index === total ? 1 : index + 1
    tmux.sendKey('Down')
    const next = await read('next slash catalog row', snapshot =>
      snapshot.selection?.index === nextIndex && snapshot.selection.total === total)
    names.push(next.selectedName)
    index = nextIndex
  }
  return names
}

const PRESET_DEGRADATION_PATTERNS = [
  /\blaunch preset unavailable\b/iu,
  /\bpreset resolution failed at startup\b/iu,
  /\bskill catalog unavailable for preset\b/iu,
  /\bpreset\b[^\n]*(?:did not mount|failed to mount|mount failed)\b/iu,
  /\b(?:fallback|falling back)\b[^\n]*\bdefault\b/iu,
  /\bstanding\b[^\n]*(?:mount|preset)[^\n]*(?:fail|unavailable|error)\b/iu,
]

export function presetDegradationLine(text) {
  return stripTerminalControl(text).split(/\r?\n/u).find(line =>
    PRESET_DEGRADATION_PATTERNS.some(pattern => pattern.test(line)))
}

function assertOfficialPresetMounted(presetId, tuiLog, tmux) {
  const text = `${readText(tuiLog)}\n${tmux.capturePane()}`
  const degradation = presetDegradationLine(text)
  if (degradation !== undefined) {
    fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} degraded instead of mounting: ${degradation.trim()}`)
  }
}

function officialPresetCatalogDiagnostic(presetId, tuiLog, tmux) {
  const pane = stripTerminalControl(tmux.capturePane())
  return [
    `official preset ${presetId} slash completion snapshot: ${JSON.stringify(slashCompletionSnapshot(pane))}`,
    'tmux pane tail:',
    redact(tail(pane, 24)),
    'TUI log tail:',
    redact(tail(readText(tuiLog), 24)),
  ].join('\\n')
}

// The official preset gate owns its own diagnostic wording; the shared
// harness only detects a generic incompatible surface.
export function assertNoPresetCompatibilityFailures(tuiLog, tmux) {
  assertNoCompatibilityFailures(tuiLog, tmux, line => `official preset smoke reported an incompatible surface: ${line}`)
}

function modelRequestSummary(records) {
  return records.map(record => ({
    markerCount: record.markerCount,
    presentTool: record.presentTool === true,
    presentInstruction: record.presentInstruction === true,
  }))
}

function modelRequestFacts(records) {
  const agentRequests = records.filter(record => record.purpose === null)
  const auxiliaryTitleRequests = records.filter(record => record.purpose === 'session-title')
  return {
    agentRequests,
    requestCount: agentRequests.length,
    auxiliaryTitleRequestCount: auxiliaryTitleRequests.length,
    unexpectedRequestCount: records.length - agentRequests.length - auxiliaryTitleRequests.length,
  }
}

export function classifyStandardPromptStage(sessionId, inputEvents, records, painted) {
  const requests = modelRequestFacts(records)
  const inserted = inputEvents.filter(event => event.event === 'inserted')
  const claimed = inputEvents.filter(event => event.event === 'claimed')
  const malformedEvents = inputEvents.some(event =>
    !['inserted', 'claimed'].includes(event.event)
    || event.sessionId !== sessionId
    || typeof event.messageId !== 'string'
    || event.messageId.length === 0)
  const chainMismatch = claimed.length > 0 && (
    inserted.length !== 1
    || claimed.length !== 1
    || inserted[0].sessionId !== claimed[0].sessionId
    || inserted[0].messageId !== claimed[0].messageId
    || inputEvents.indexOf(inserted[0]) > inputEvents.indexOf(claimed[0])
  )
  let stage
  if (malformedEvents || chainMismatch || inserted.length > 1 || claimed.length > 1
    || requests.requestCount > 1 || requests.auxiliaryTitleRequestCount > 1 || requests.unexpectedRequestCount > 0) {
    stage = 'DUPLICATE_OR_MISMATCHED_PROMPT'
  } else if (requests.requestCount === 1 && (inserted.length !== 1 || claimed.length !== 1)) {
    stage = 'PROBE_NOT_QUALIFIED'
  } else if (inserted.length === 0) {
    stage = 'INPUT_NOT_ADMITTED'
  } else if (claimed.length === 0) {
    stage = 'INBOX_NOT_CLAIMED'
  } else if (requests.requestCount === 0) {
    stage = 'MODEL_STREAM_NOT_REACHED'
  } else if (requests.agentRequests[0].presentTool !== true || requests.agentRequests[0].markerCount !== 1 || requests.agentRequests[0].presentInstruction !== true) {
    stage = 'DUPLICATE_OR_MISMATCHED_PROMPT'
  } else if (!painted) {
    stage = 'ANSWER_NOT_PAINTED'
  }
  return {
    stage,
    inputInserted: inserted.length,
    inputClaimed: claimed.length,
    requestCount: requests.requestCount,
    auxiliaryTitleRequestCount: requests.auxiliaryTitleRequestCount,
    unexpectedRequestCount: requests.unexpectedRequestCount,
    modelRequests: modelRequestSummary(requests.agentRequests),
  }
}

export function standardPromptTimeoutDiagnostic(stage, surfaceAlive, header, inputEvents, records) {
  const requests = modelRequestFacts(records)
  return JSON.stringify({
    stage,
    surfaceAlive,
    headerPresent: typeof header?.sessionId === 'string' && header.sessionId.length > 0,
    inputInserted: inputEvents.filter(event => event.event === 'inserted').length,
    inputClaimed: inputEvents.filter(event => event.event === 'claimed').length,
    requestCount: requests.requestCount,
    auxiliaryTitleRequestCount: requests.auxiliaryTitleRequestCount,
    unexpectedRequestCount: requests.unexpectedRequestCount,
    modelRequests: modelRequestSummary(requests.agentRequests),
  })
}

export function writeOfficialPresetFailureEvidence(path, {
  presetId,
  stage,
  error,
  surfaceAlive,
  version,
  mode,
  candidate,
  header,
  inputEvents,
  records,
  pane,
  scrollback,
  tuiLog,
  timeline = {},
  entry,
  diagnosticErrors = [],
}) {
  if (path === undefined) return
  try {
    if (existsSync(path)) return
    const requests = modelRequestFacts(records)
    const sessionId = header?.sessionId ?? null
    const tuiLogRedacted = redact(tuiLog)
    const plainLog = stripTerminalControl(tuiLogRedacted)
    const scrollbackText = typeof scrollback === 'string'
      ? scrollback
      : typeof scrollback?.text === 'string' ? scrollback.text : ''
    const boundedTail = (text, maxChars) => ({
      text: text.slice(-maxChars),
      truncated: text.length > maxChars,
      totalChars: text.length,
    })
    const boundedHead = (text, maxChars) => ({
      text: text.slice(0, maxChars),
      truncated: text.length > maxChars,
      totalChars: text.length,
    })
    const rawLogTail = boundedTail(tuiLogRedacted, 12_000)
    const plainLogTail = boundedTail(plainLog, 12_000)
    const scrollbackTail = boundedTail(redact(scrollbackText), 12_000)
    const paneRedacted = redact(pane)
    const paneTailSource = tail(paneRedacted, 40)
    const paneTail = paneTailSource.slice(-4_000)
    const elapsed = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end)
      ? end - start
      : null
    const timingMs = {
      inputToEnter: elapsed(timeline.composerVisibleAt, timeline.enterSentAt),
      enterToPaint: elapsed(timeline.enterSendStartedAt, timeline.terminalObservedAt),
    }
    const report = {
      presetId,
      stage,
      phase: error instanceof CompatFailure ? error.phase : 'UNEXPECTED_FAILURE',
      failureSummary: ({
        PRESET_STATUS_NOT_PAINTED: 'The expected /preset status result was not newly visible in the current terminal pane.',
        'session-surface': 'The TUI never painted the new Session head after /new created it.',
        INPUT_NOT_ADMITTED: 'The standard user input did not reach the Agent Inbox.',
        INBOX_NOT_CLAIMED: 'The inserted standard user message was not claimed by the Agent Loop.',
        MODEL_STREAM_NOT_REACHED: 'The claimed standard user message did not reach the mock model stream.',
        ANSWER_NOT_PAINTED: 'The mock model answer was not painted in the terminal.',
        DUPLICATE_OR_MISMATCHED_PROMPT: 'The Inbox identity chain or unique mock request did not match.',
        PROBE_NOT_QUALIFIED: 'A model request occurred without a complete observed Inbox identity chain.',
      })[stage] ?? (error instanceof CompatFailure ? 'official preset smoke assertion failed' : 'official preset smoke threw an unexpected error'),
      surfaceAlive,
      mode,
      version,
      candidate: basename(candidate ?? '(unknown)'),
      sessionId,
      header: {
        present: typeof header?.sessionId === 'string' && header.sessionId.length > 0,
        sessionId: header?.sessionId ?? null,
        agentPreset: typeof header?.agentPreset === 'string' ? header.agentPreset : null,
      },
      inputInserted: inputEvents.filter(event => event.event === 'inserted').length,
      inputClaimed: inputEvents.filter(event => event.event === 'claimed').length,
      requestCount: requests.requestCount,
      auxiliaryTitleRequestCount: requests.auxiliaryTitleRequestCount,
      unexpectedRequestCount: requests.unexpectedRequestCount,
      modelRequests: modelRequestSummary(requests.agentRequests),
      timeline,
      timingMs,
      entryDiagnostics: entry === undefined ? null : {
        headerBeforeEnter: entry.headerBeforeEnter === undefined ? null : {
          present: typeof entry.headerBeforeEnter?.sessionId === 'string' && entry.headerBeforeEnter.sessionId.length > 0,
          sessionId: entry.headerBeforeEnter?.sessionId ?? null,
          agentPreset: typeof entry.headerBeforeEnter?.agentPreset === 'string' ? entry.headerBeforeEnter.agentPreset : null,
        },
        paneBeforeEnter: boundedHead(redact(typeof entry.paneBeforeEnter === 'string' ? entry.paneBeforeEnter : ''), 4_000),
      },
      paneTail,
      paneTailTruncated: paneRedacted.split(/\r?\n/u).length > 40 || paneTailSource.length > 4_000,
      paneTailTotalChars: paneRedacted.length,
      scrollbackTail: scrollbackTail.text,
      scrollbackTruncated: scrollbackTail.truncated || scrollback?.truncated === true,
      scrollbackTotalChars: scrollbackTail.totalChars,
      scrollbackHistoryLines: scrollback?.totalHistoryLines ?? null,
      tuiLogTail: rawLogTail.text,
      tuiLogTailTruncated: rawLogTail.truncated,
      tuiLogTailTotalChars: rawLogTail.totalChars,
      tuiLogTailPlain: plainLogTail.text,
      tuiLogTailPlainTruncated: plainLogTail.truncated,
      tuiLogTailPlainTotalChars: plainLogTail.totalChars,
      diagnosticErrors: diagnosticErrors.map(message => redact(message)),
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, redactedJson(report), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  } catch {
    console.error('OFFICIAL_PRESETS_DIAGNOSTIC_WRITE_FAILURE')
  }
}

function readJsonLines(path) {
  const text = readFileSync(path, 'utf8').trim()
  return text === '' ? [] : text.split(/\r?\n/u).map(line => JSON.parse(line))
}

export function assertOfficialPresetHeader(presetId, evidencePath) {
  const evidence = readOptionalJson(evidencePath)
  if (evidence?.error !== undefined) {
    fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} durable header probe failed: ${String(evidence.error)}`)
  }
  if (evidence?.agentPreset !== presetId) {
    fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} durable header mismatch: ${String(evidence?.agentPreset ?? '(missing)')}`)
  }
  if (typeof evidence?.sessionId !== 'string' || evidence.sessionId.length === 0) {
    fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} durable header probe returned no session id`)
  }
}

/** Query the live preset without mutating it through the /preset picker. */
export function officialPresetStatusCommand() {
  return '/preset status'
}

export function officialPresetStatusPainted(presetId, previousPane, pane) {
  // The pristine shipped registry defaults to standard; --preset is launch-only.
  const result = `preset: ${presetId} · default: standard`
  const matches = text => stripTerminalControl(text).split(/\r?\n/u)
    .filter(line => line.trimEnd().endsWith(result)).length
  return matches(previousPane) === 0 && matches(pane) === 1
}

export async function smokeOfficialPresetMounts(
  invocation,
  workDir,
  env,
  promptEvidencePath,
  { candidate = '(unknown)', version = '(unknown)', mode = process.env.DSH_MODE ?? 'npm' } = {},
  tmuxFactory = tmuxRunner,
) {
  for (const presetId of OFFICIAL_PRESET_IDS) {
    const socket = `dsh-preset-health-${process.pid}-${presetId}`
    const session = `preset-health-${process.pid}-${presetId}`
    const tmux = tmuxFactory(socket, session, env)
    const launcher = join(workDir, `run-preset-${presetId}.sh`)
    const tuiLog = join(workDir, `preset-${presetId}.tui.log`)
    let failureStage = 'boot'
    let header
    let inputEvents = []
    let records = []
    let presetStatusTimeline = {}
    let presetStatusPaneBefore = ''
    const presetStatusEntry = {}
    let daemon
    let startedClient = false
    let completed = false
    let primaryError
    let diagnosticErrors = []
    writeLauncher(launcher, invocation, env, presetId)
    const typeComposerDraft = async (text, label) => {
      failureStage = `${label}-composer`
      tmux.sendLiteral(text)
      await waitUntil(`official preset ${presetId} ${label} composer draft`, TIMEOUTS.command, () => {
        if (!tmux.hasSession()) return false
        return slashCompletionSnapshot(tmux.capturePane()).composerInput === text
      }, 'COMPAT_INPUT_FAILURE')
    }
    const clearComposerDraft = async (label) => {
      failureStage = `${label}-clear`
      tmux.sendKey('Escape')
      await delay(120)
      tmux.sendLiteral('\x7f'.repeat(160))
      await waitUntil(`official preset ${presetId} ${label} composer cleared`, TIMEOUTS.input, () => {
        if (!tmux.hasSession()) return false
        return slashCompletionSnapshot(tmux.capturePane()).composerInput === ''
      }, 'COMPAT_INPUT_FAILURE')
    }
    const sendComposerLine = async (text, label, timing, entry) => {
      if (timing !== undefined) timing.startedAt = Date.now()
      failureStage = `${label}-composer-visible`
      tmux.sendLiteral(text)
      await waitUntil(`official preset ${presetId} ${label} composer line`, TIMEOUTS.command, () => {
        if (!tmux.hasSession()) return false
        const pane = tmux.capturePane()
        const visible = composerContainsExactInput(pane, text)
        if (visible) {
          if (timing !== undefined) timing.composerVisibleAt = Date.now()
          if (entry !== undefined) {
            // The Enter-time facts a later timeout must show: the composer
            // line, the Session scope the probe has confirmed, and whether
            // the TUI had already painted the live Session head.
            entry.paneBeforeEnter = pane
            entry.headerBeforeEnter = readOptionalJson(env.DSH_SMOKE_HEADER_EVIDENCE)
          }
        }
        return visible
      }, 'COMPAT_INPUT_FAILURE')
      failureStage = `${label}-enter`
      if (timing !== undefined) timing.enterSendStartedAt = Date.now()
      tmux.sendKey('Enter')
      if (timing !== undefined) timing.enterSentAt = Date.now()
    }
    try {
      rmSync(env.DSH_SMOKE_HEADER_EVIDENCE, { force: true })
      const plan = currentPtyScriptArgv(shellQuote(launcher), { output: tuiLog })
      const started = tmux.tmux([
        'new-session', '-d', '-s', session, '-x', '80', '-y', '24',
        [plan.program, ...plan.args].map(shellQuote).join(' '),
      ])
      if (started.status !== 0) {
        fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} could not start:\n${resultText(started)}`)
      }
      startedClient = true
      await waitUntil(`official preset ${presetId} boot`, TIMEOUTS.boot, () => {
        if (!tmux.hasSession()) return false
        return tmux.capturePane().includes('❯')
      }, 'COMPAT_BOOT_FAILURE')
      daemon = assertDefaultDaemon(invocation, workDir, env)
      assertNoPresetCompatibilityFailures(tuiLog, tmux)
      assertOfficialPresetMounted(presetId, tuiLog, tmux)

      // No pending /preset override is installed here: /new must carry the
      // launch-time --preset through the effective-preset path. This makes the
      // matrix prove the actual launch contract instead of retesting a manual
      // sessionless override.
      await sendComposerLine('/new', 'session-create')
      // The command result is a transient UI line; the durable probe below is
      // the canonical evidence that /new created the requested session.
      failureStage = 'session-header'
      await waitUntil(`official preset ${presetId} durable header`, TIMEOUTS.command, () => {
        const evidence = readOptionalJson(env.DSH_SMOKE_HEADER_EVIDENCE)
        if (evidence?.error !== undefined) {
          fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} durable header probe failed: ${String(evidence.error)}`)
        }
        if (evidence?.agentPreset !== undefined && evidence.agentPreset !== presetId) {
          fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} durable header mismatch: ${String(evidence.agentPreset)}`)
        }
        return evidence?.agentPreset === presetId
          && typeof evidence?.sessionId === 'string'
          && evidence.sessionId.length > 0
      }, 'COMPAT_BOOT_FAILURE')
      header = readOptionalJson(env.DSH_SMOKE_HEADER_EVIDENCE)
      assertOfficialPresetHeader(presetId, env.DSH_SMOKE_HEADER_EVIDENCE)
      // The durable header proves the HOST created the Session; it is NOT
      // input readiness. The Client publishes the owner and hydrates
      // the TUI surface AFTER that create (and after the Workspace membership
      // write), so a submission in this gap used to be routed against the
      // still-sessionless surface and silently disappear. Wait for the LIVE
      // SESSION HEAD instead: the welcome card's session row is rendered from
      // `liveAgent()`, so seeing this Session's id in the pane is the positive
      // proof that the TUI has published it. No fixed delay, no timeout change.
      failureStage = 'session-surface'
      await waitUntil(`official preset ${presetId} live session surface`, TIMEOUTS.command, () => {
        if (!tmux.hasSession()) return false
        return tmux.capturePane().includes(header.sessionId)
      }, 'COMPAT_BOOT_FAILURE')

      failureStage = 'preset-status-input'
      presetStatusPaneBefore = tmux.capturePane()
      await sendComposerLine(officialPresetStatusCommand(), 'preset-status', presetStatusTimeline, presetStatusEntry)
      failureStage = 'PRESET_STATUS_NOT_PAINTED'
      await waitUntil(`official preset ${presetId} visible status result`, TIMEOUTS.command, () => {
        if (!tmux.hasSession()) return false
        const pane = tmux.capturePane()
        return pane.includes(header.sessionId) && officialPresetStatusPainted(presetId, presetStatusPaneBefore, pane)
      }, 'COMPAT_BOOT_FAILURE')
      presetStatusTimeline.terminalObservedAt = Date.now()
      assertNoPresetCompatibilityFailures(tuiLog, tmux)
      assertOfficialPresetMounted(presetId, tuiLog, tmux)
      console.log(`OFFICIAL_PRESET_STATUS ${JSON.stringify({ presetId, sessionId: header.sessionId, defaultPreset: 'standard', hostPid: daemon.host.pid, clientPid: daemon.client.pid, instance: daemon.instance })}`)

      if (presetId === 'standard' && promptEvidencePath !== undefined && env.DSH_SMOKE_INPUT_EVIDENCE !== undefined) {
        const standardPrompt = STANDARD_PROMPT
        writeFileSync(env.DSH_SMOKE_INPUT_EVIDENCE, '', { encoding: 'utf8', mode: 0o600 })
        await sendComposerLine(standardPrompt, 'standard-prompt')
        failureStage = 'standard-prompt-inbox-and-stream'
        try {
          await waitUntil('Standard prompt Inbox admission and model stream', TIMEOUTS.command, () => {
            inputEvents = readJsonLines(env.DSH_SMOKE_INPUT_EVIDENCE)
            records = readJsonLines(promptEvidencePath)
            const diagnostic = classifyStandardPromptStage(header.sessionId, inputEvents, records, false)
            if (diagnostic.stage === 'DUPLICATE_OR_MISMATCHED_PROMPT') {
              fail('COMPAT_BOOT_FAILURE', `Standard prompt qualification mismatch: ${standardPromptTimeoutDiagnostic(diagnostic.stage, tmux.hasSession(), header, inputEvents, records)}`)
            }
            return diagnostic.stage === 'ANSWER_NOT_PAINTED'
          }, 'COMPAT_BOOT_FAILURE')
        } catch (error) {
          if (!(error instanceof CompatFailure)) throw error
          const diagnostic = classifyStandardPromptStage(header.sessionId, inputEvents, records, false)
          failureStage = diagnostic.stage ?? 'MODEL_STREAM_NOT_REACHED'
          fail(error.phase, `${error.message}; qualification=${standardPromptTimeoutDiagnostic(failureStage, tmux.hasSession(), header, inputEvents, records)}`)
        }

        failureStage = 'ANSWER_NOT_PAINTED'
        try {
          await waitUntil('Standard prompt answer', TIMEOUTS.command, () => {
            inputEvents = readJsonLines(env.DSH_SMOKE_INPUT_EVIDENCE)
            records = readJsonLines(promptEvidencePath)
            const diagnostic = classifyStandardPromptStage(header.sessionId, inputEvents, records, false)
            if (diagnostic.stage !== 'ANSWER_NOT_PAINTED') {
              failureStage = diagnostic.stage
              fail('COMPAT_BOOT_FAILURE', `Standard prompt qualification changed: ${standardPromptTimeoutDiagnostic(failureStage, tmux.hasSession(), header, inputEvents, records)}`)
            }
            return tmux.hasSession() && standardPromptAnswerVisible(tmux.capturePane())
          }, 'COMPAT_BOOT_FAILURE')
        } catch (error) {
          if (!(error instanceof CompatFailure)) throw error
          fail(error.phase, `${error.message}; qualification=${standardPromptTimeoutDiagnostic(failureStage, tmux.hasSession(), header, inputEvents, records)}`)
        }
        const completed = classifyStandardPromptStage(header.sessionId, inputEvents, records, true)
        if (completed.stage !== undefined) {
          failureStage = completed.stage
          fail('COMPAT_BOOT_FAILURE', `Standard prompt qualification failed: ${standardPromptTimeoutDiagnostic(failureStage, tmux.hasSession(), header, inputEvents, records)}`)
        }
        console.log(`OFFICIAL_PRESET_STANDARD_PROMPT ${JSON.stringify(completed)}`)
      }

      // Slash-completion channel POSITIVE CONTROL in THIS terminal: typing the
      // already-existing `/new` candidate proves the popup is observable here.
      // The retired `/help` SettingsList is no longer the catalog read surface.
      await typeComposerDraft('/new', 'completion-positive-control')
      failureStage = 'completion-positive-control'
      try {
        await waitUntil(`official preset ${presetId} /new completion`, TIMEOUTS.command, () => {
          if (!tmux.hasSession()) return false
          const snapshot = slashCompletionSnapshot(tmux.capturePane())
          return snapshot.composerInput === '/new' && snapshot.candidates.includes('new')
        }, 'COMPAT_BOOT_FAILURE')
      } catch (error) {
        if (!(error instanceof CompatFailure)) throw error
        fail(error.phase, `${error.message}\n${officialPresetCatalogDiagnostic(presetId, tuiLog, tmux)}`)
      }
      await clearComposerDraft('completion-positive-control')

      // Minimal and Chat's zero-match result is an async popup close, not a distinct
      // paint receipt. Prove absence from the settled full catalog in this
      // SAME composer, then type /goal without executing it. The empty
      // prefix returns every command; exact goal, if registered, must occur
      // in that catalog and match its own name. No empty-frame timing guess.
      const shouldHaveGoal = presetId !== 'minimal' && presetId !== 'chat'
      let settledCatalog
      if (!shouldHaveGoal) {
        await typeComposerDraft('/', 'catalog-negative-control')
        failureStage = 'command-catalog'
        settledCatalog = await observeSettledSlashCatalog(tmux)
        if (!settledCatalog.includes('new') || settledCatalog.includes('goal')) {
          fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} settled catalog mismatch: ${JSON.stringify(settledCatalog)}`)
        }
        await clearComposerDraft('catalog-negative-control')
      }

      await typeComposerDraft('/goal', 'goal-completion')
      failureStage = 'command-catalog'
      try {
        if (shouldHaveGoal) {
          await waitUntil(`official preset ${presetId} /goal completion`, TIMEOUTS.command, () => {
            if (!tmux.hasSession()) return false
            const snapshot = slashCompletionSnapshot(tmux.capturePane())
            return snapshot.composerInput === '/goal' && snapshot.candidates.includes('goal')
          }, 'COMPAT_BOOT_FAILURE')
        }
      } catch (error) {
        if (!(error instanceof CompatFailure)) throw error
        fail(error.phase, `${error.message}\n${officialPresetCatalogDiagnostic(presetId, tuiLog, tmux)}`)
      }
      const goalSnapshot = slashCompletionSnapshot(tmux.capturePane())
      if (goalSnapshot.composerInput !== '/goal') {
        fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} lost the current /goal draft\n${officialPresetCatalogDiagnostic(presetId, tuiLog, tmux)}`)
      }
      if (goalSnapshot.candidates.includes('goal') !== shouldHaveGoal) {
        fail('COMPAT_BOOT_FAILURE', `official preset ${presetId} /goal completion mismatch (expected ${String(shouldHaveGoal)}): ${JSON.stringify(goalSnapshot)}`)
      }
      console.log(`OFFICIAL_PRESET_COMPLETION_EVIDENCE ${JSON.stringify({
        presetId,
        positiveControl: '/new',
        composerInput: goalSnapshot.composerInput,
        expectGoal: shouldHaveGoal,
        ...(shouldHaveGoal ? { candidates: goalSnapshot.candidates } : { settledCatalog }),
      })}`)
      await clearComposerDraft('goal-completion')
      await sendComposerLine('/exit', 'exit')
      failureStage = 'shutdown'
      await waitUntil(`official preset ${presetId} shutdown`, TIMEOUTS.dispose, () => !tmux.hasSession(), 'COMPAT_DISPOSE_FAILURE')
      await stopDefaultDaemon(invocation, workDir, env, daemon)
      completed = true
      console.log(`OFFICIAL_PRESET_QUIESCENT ${presetId}`)
    } catch (error) {
      primaryError = error
      const latestHeader = header ?? readOptionalJson(env.DSH_SMOKE_HEADER_EVIDENCE)
      let pane = ''
      try {
        pane = tmux.capturePane()
      } catch (captureError) {
        diagnosticErrors.push(`tmux pane could not be captured: ${captureError instanceof Error ? captureError.message : String(captureError)}`)
      }
      let scrollback
      try {
        scrollback = tmux.captureScrollback(200)
      } catch (captureError) {
        diagnosticErrors.push(`tmux scrollback could not be captured: ${captureError instanceof Error ? captureError.message : String(captureError)}`)
      }
      let surfaceAlive = false
      try {
        surfaceAlive = tmux.hasSession()
      } catch (captureError) {
        diagnosticErrors.push(`tmux session status could not be read: ${captureError instanceof Error ? captureError.message : String(captureError)}`)
      }
      const log = readText(tuiLog)
      writeOfficialPresetFailureEvidence(env.OFFICIAL_PRESETS_FAILURE_EVIDENCE, {
        presetId,
        stage: failureStage,
        error,
        surfaceAlive,
        version,
        mode,
        candidate,
        header: latestHeader,
        inputEvents,
        records,
        pane,
        scrollback,
        tuiLog: log,
        timeline: presetStatusTimeline,
        entry: presetStatusEntry,
        diagnosticErrors,
      })
      throw error
    } finally {
      tmux.stop()
      if (startedClient && !completed) {
        try { await recoverDefaultDaemon(invocation, workDir, env, daemon) }
        catch (cleanupError) {
          cleanupError.preserveSmokeRoot = true
          throw new AggregateError([primaryError, cleanupError], 'official preset failed and Daemon cleanup failed')
        }
      }
    }
  }
}

async function main() {
  const smokeArgs = process.argv.slice(2)
  const tarball = resolveTarball(candidateArgument(smokeArgs))
  validateCandidateTarball(tarball)
  const distributionPath = distributionArgument(smokeArgs)
  const configuredMode = process.env.DSH_MODE
  if (configuredMode !== undefined && configuredMode !== 'source' && configuredMode !== 'npm') {
    throw new Error(`unsupported DSH_MODE ${JSON.stringify(configuredMode)}; expected source or npm`)
  }
  if (configuredMode === 'source' && distributionPath === undefined) {
    throw new Error('DSH_MODE=source requires --distribution')
  }
  if (configuredMode === 'npm' && distributionPath !== undefined) {
    throw new Error('DSH_MODE=npm must not receive --distribution')
  }
  const sourceConfig = sourceConfigForArgs(smokeArgs)
  const targetDshVersion = sourceConfig?.expectedVersion ?? npmDshVersion()
  const distribution = distributionPath === undefined
    ? loadDshDistribution({ mode: 'npm', version: targetDshVersion })
    : loadDshDistribution({
      mode: 'source',
      manifest: resolve(distributionPath),
      packageJson: join(PACKAGE_ROOT, 'package.json'),
      sourceConfig,
    })
  if (distribution.version !== targetDshVersion) {
    throw new Error(`DSH distribution version mismatch: expected ${targetDshVersion}, got ${distribution.version}`)
  }
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-official-presets-'))
  const home = join(workDir, 'home')
  const dshHome = join(workDir, 'dsh-home')
  const harnessDir = join(workDir, 'harness')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(harnessDir, { recursive: true })
  writeFileSync(join(workDir, 'npmrc'), 'registry=https://registry.npmjs.org\n', 'utf8')
  const evidencePath = join(workDir, 'evidence.json')
  const promptEvidencePath = join(workDir, 'prompt-evidence.jsonl')
  const inputEvidencePath = join(workDir, 'input-evidence.jsonl')
  writeFileSync(promptEvidencePath, '', { encoding: 'utf8', mode: 0o600 })
  writeFileSync(inputEvidencePath, '', { encoding: 'utf8', mode: 0o600 })
  const env = {
    ...isolatedEnvironment(workDir, home, dshHome, evidencePath),
    DSH_SMOKE_PROMPT_EVIDENCE: promptEvidencePath,
    DSH_SMOKE_INPUT_EVIDENCE: inputEvidencePath,
    OFFICIAL_PRESETS_FAILURE_EVIDENCE: process.env.OFFICIAL_PRESETS_FAILURE_EVIDENCE,
  }

  let preserveRoot = false
  try {
    let installEnv = env
    if (distribution.kind === 'npm') {
      const installCacheRoot = prepareInstallCache({
        tmpBase: workDir,
        override: process.env.DSH_TEST_INSTALL_CACHE_ROOT,
        candidateTarballs: [tarball],
      })
      installEnv = installCacheEnvironment(env, installCacheRoot)
    }
    writeFileSync(join(harnessDir, 'package.json'), JSON.stringify({
      name: 'dsh-official-presets-harness',
      private: true,
      type: 'module',
      dependencies: {
        '@deepseek-ai/dsh': targetDshVersion,
      },
    }, null, 2) + '\n', 'utf8')
    const pnpm = run(PNPM_COMMAND, ['--version'], { cwd: harnessDir, env })
    if (pnpm.status !== 0) throw new Error(`pnpm is unavailable:\n${commandOutput(pnpm)}`)
    runPnpmInstall(harnessDir, installEnv, distribution)

    const dsh = dshInvocation(harnessDir)
    const version = runDsh(dsh, ['--version'], harnessDir, env)
    if (version.status !== 0) throw new Error(`installed DSH --version failed:\n${commandOutput(version)}`)
    requireExactVersion('DSH', commandOutput(version).split(/\r?\n/u).find(line => line.trim() !== '')?.trim(), targetDshVersion)

    const promptPackage = writePromptQualificationPackage(workDir, targetDshVersion)
    runPnpmInstall(promptPackage, installEnv, distribution)
    const promptLlmManifest = createRequire(join(promptPackage, 'package.json')).resolve('@deepseek-ai/dsh-llm/package.json')
    requireExactVersion('@deepseek-ai/dsh-llm qualification dependency', readOptionalJson(promptLlmManifest)?.version, targetDshVersion)
    installPlugin(dsh, tarball, harnessDir, installEnv, false)
    installPlugin(dsh, promptPackage, harnessDir, installEnv, false)
    installPlugin(dsh, writeHeaderProbePackage(workDir), harnessDir, installEnv, false)
    await smokeOfficialPresetMounts(dsh, workDir, env, promptEvidencePath, {
      candidate: tarball,
      version: targetDshVersion,
      mode: distributionPath === undefined ? 'npm' : 'source',
    })
    console.log(`official preset assembly smoke passed — ${basename(tarball)} × DSH ${targetDshVersion}`)
  } catch (error) {
    preserveRoot = error instanceof AggregateError
      && error.errors.some(cause => cause?.preserveSmokeRoot === true)
    throw error
  } finally {
    if (!preserveRoot && process.env.OFFICIAL_PRESETS_KEEP !== '1' && scopedDaemonProcesses(env).length === 0) rmSync(workDir, { recursive: true, force: true })
    else console.error(`preserved official preset environment: ${workDir}`)
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`OFFICIAL_PRESETS_FAILURE: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
