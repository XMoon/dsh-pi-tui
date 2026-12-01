/**
 * Isolated fixture writers for the split-process smoke lanes.
 *
 * Both fixtures are copied INTO the installed profile so their official
 * `@deepseek-ai/*` imports resolve from that profile (never from the
 * repository checkout), exactly like a production profile row. Importing this
 * module performs no I/O.
 *
 * @module split-smoke-fixtures
 */

import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml, stringify as yamlStringify } from 'yaml'

import { SplitSmokeAssertionError, SplitSmokeWaitError } from './split-smoke-diagnostics.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

function assert(condition, message) {
  if (!condition) throw new SplitSmokeAssertionError(message)
}

function sleep(ms) {
  return new Promise(resolveSleep => setTimeout(resolveSleep, ms))
}

/** The historical offline-LLM fixture identity the existing lanes still consume. */
export const LEGACY_OFFLINE_LLM_IDENTITY = 'm4b2s-stub-llm'
/** The semantic offline-LLM fixture identity of the single-package bundled path. */
export const SPLIT_OFFLINE_LLM_IDENTITY = 'split-offline-llm'

/**
 * The fixed offline-LLM fixture identities and their generated file names. A
 * bundled single-package profile carries the semantic identity; the historical
 * lanes keep their exact file/plugin names and output.
 */
const OFFLINE_LLM_FIXTURES = new Map([
  [LEGACY_OFFLINE_LLM_IDENTITY, { stubFile: 'm4b2s-stub-llm.mjs', patchFile: 'm4b2s-llm.patch.yml' }],
  [SPLIT_OFFLINE_LLM_IDENTITY, { stubFile: 'split-offline-llm.mjs', patchFile: 'split-offline-llm.patch.yml' }],
])

/** The test-only offline Host LLM route (official Loader row + patch override). */
export function writeSurfaceLlmFixture(profileDir, workDir, identity = LEGACY_OFFLINE_LLM_IDENTITY) {
  const names = OFFLINE_LLM_FIXTURES.get(identity)
  assert(names !== undefined, `unknown offline LLM fixture identity: ${String(identity)}`)
  const stubPath = join(profileDir, names.stubFile)
  const promptEvidencePath = join(workDir, 'prompt-evidence.jsonl')
  writeFileSync(promptEvidencePath, '', { mode: 0o600 })
  const fixtureSource = `import { appendFileSync } from 'node:fs'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
export const name = '${identity}'
export const inject = ['llm']
const evidencePath = process.env.SPLIT_PROCESS_PROMPT_EVIDENCE
const guidanceMarker = 'Prefer showing the primary results within your final response'
const presentInstruction = 'Use present to publish complete deliverables'
function textOf(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textOf).join('\\n')
  if (value !== null && typeof value === 'object') {
    const record = value
    if (Object.hasOwn(record, 'content')) return textOf(record.content)
    if (Object.hasOwn(record, 'text')) return textOf(record.text)
  }
  return ''
}
function recordPrompt(options) {
  if (evidencePath === undefined || evidencePath === '') return
  const systemText = [options.system, ...(options.messages ?? [])
    .filter(message => message?.role === 'system')
    .map(message => message.content)]
    .map(textOf).join('\\n')
  const allText = [options.system, ...(options.messages ?? [])
    .map(message => message.content)]
    .map(textOf).join('\\n')
  const userText = [...(options.messages ?? [])].reverse()
    .find(message => message?.role === 'user')?.content
  const markerCount = systemText.split(guidanceMarker).length - 1
  const toolNames = Array.isArray(options.tools)
    ? options.tools.map(tool => tool?.name).filter(name => typeof name === 'string').sort()
    : []
  appendFileSync(evidencePath, JSON.stringify({
    markerCount,
    presentInstruction: systemText.includes(presentInstruction),
    presentTool: toolNames.includes('present'),
    toolNames,
    // The official session-reference additional context is appended as a
    // user message, not system copy: record its stable heading and the
    // canonical mention before Host normalization.
    referencedSessions: allText.includes('## Referenced sessions'),
    canonicalSessionUri: allText.includes('dsh-session:'),
    userText: textOf(userText),
    // M6 PR-C C4: the model-facing TUI prompt-section facts (the parity sink).
    focusSection: systemText.includes('# Focus mode'),
    progressSection: systemText.includes('# Progress updates:'),
    responseSection: systemText.includes('# Response style:'),
    gitSection: systemText.includes('# Git attribution'),
  }) + '\\n', { mode: 0o600 })
}
class StubLlmAdapter extends LlmAdapter {
  resolveModel(provider, model) { return Promise.resolve({ provider: 'stub', id: model, name: model }) }
  listModels() { return Promise.resolve([{ provider: 'stub', id: 'stub', name: 'stub' }]) }
  async *stream(options) {
    recordPrompt(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'stub answer' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'stub answer' } }
  }
}
export function apply(ctx) { ctx.llm.registerAdapter(['stub'], new StubLlmAdapter()) }
`
  writeFileSync(stubPath, fixtureSource, { mode: 0o600 })
  const patchPath = join(workDir, names.patchFile)
  writeFileSync(patchPath, [
    '- insert:',
    `    - id: ${identity}`,
    `      name: '${pathToFileURL(stubPath).href}'`,
    '      inject: [llm]',
    '- id: agent-default-model',
    '  config:',
    '    provider: stub',
    '    model: stub',
    '',
  ].join('\n'), { mode: 0o600 })
  return { stubPath, patchPath, promptEvidencePath }
}

/**
 * The isolated Host workload overlay. The fixture file is copied into
 * the installed profile so its official `@deepseek-ai/*` imports resolve from
 * that profile (never from the repository checkout), exactly like the stub
 * LLM row above. One row registers the scripted adapter; `agent-default-model`
 * routes the Agent to it.
 */
export function writeC1WorkFixture(profileDir, workDir, options = {}) {
  const source = join(SCRIPT_DIR, '..', 'fixtures', 'split-process-host-work.mjs')
  const fixturePath = join(profileDir, 'split-process-host-work.mjs')
  writeFileSync(fixturePath, readFileSync(source), { mode: 0o600 })
  chmodSync(fixturePath, 0o600)
  // B0/B1: the run-owned stdio MCP server lives in the SAME isolated profile
  // as the Host fixture, so the Host fixture can hand its absolute path to the
  // official McpClient without ever resolving it from the checkout.
  let scopedMcpServerPath
  if (options.scopedMcpB0 === true || options.scopedMcpB1 === true) {
    scopedMcpServerPath = join(profileDir, 'scoped-mcp-b0-server.mjs')
    writeFileSync(scopedMcpServerPath, readFileSync(join(SCRIPT_DIR, '..', 'fixtures', 'scoped-mcp-b0-server.mjs')), { mode: 0o600 })
    chmodSync(scopedMcpServerPath, 0o600)
  }
  let historyExtraPath
  if (options.historyExtra === true) {
    historyExtraPath = join(profileDir, 'host-history-search-extra.mjs')
    writeFileSync(historyExtraPath, readFileSync(join(SCRIPT_DIR, '..', 'fixtures', 'host-history-search-extra.mjs')), { mode: 0o600 })
    chmodSync(historyExtraPath, 0o600)
  }
  const rows = [
    '- insert:',
    '    - id: split-process-host-work',
    `      name: '${pathToFileURL(fixturePath).href}'`,
    `      inject: [llm, tools, jobs, subagents, agents, typertGateway, connection, skills${options.officialAuthorization === true ? ', authorization' : ''}${options.officialCredentials === true ? ', credentials' : ''}${options.shellPolicyPatches === true ? ', settings' : ''}${options.fileProbe === true || options.imageProbe === true ? ', attachments' : ''}${options.imageProbe === true ? ', agentDefaultModel' : ''}${options.markdownProbe === true ? ', workingDirectory' : ''}${options.webSettingsProbe === true ? ', settings, credentials' : ''}${options.mcpManagerProbe === true ? ', mcpManager' : ''}]`,
    ...(historyExtraPath === undefined ? [] : [
      '    - id: host-history-search-extra',
      `      name: '${pathToFileURL(historyExtraPath).href}'`,
      '      inject: [agents, workingDirectory, sessionController]',
    ]),
    // The default agent route is normally forced to the offline fixture. A case
    // that must exercise the OFFICIAL writable `agent-default-model` profile
    // entry (the sessionless default-model save) sets `keepBaseDefaultModel` so
    // the base profile row is neither overridden (which the ConfigEditor
    // refuses to edit) nor masked across a restart.
    ...(options.keepBaseDefaultModel === true ? [] : [
      '- id: agent-default-model',
      '  config:',
      '    provider: c1-qualification',
      '    model: c1',
      '',
    ]),
    // The official bounded content search is opt-in (`openAt: never` in the
    // base bundle). A qualification that proves the Installed official search
    // path asks for the REAL SQLite index explicitly; no other fixture enables
    // it, and a scene that never searches opens no index.
    ...(options.enableSessionSearch === true ? [
      '- id: session-query-sqlite',
      '  config:',
      "    path: ':memory:'",
      '    openAt: first-search',
      '',
    ] : []),
    ...(options.imageProbe === true ? [
      '- id: attachment-local',
      '  config:',
      '    maxImageBytes: 2097152',
      '    maxImagesPerMessage: 4',
      '    maxMessageImageBytes: 8388608',
      '',
    ] : []),
  ]
  const patchPath = join(workDir, 'm4-c1-work.patch.yml')
  writeFileSync(patchPath, rows.join('\n'), { mode: 0o600 })
  chmodSync(patchPath, 0o600)
  const policyPatchPath = policy => {
    const path = join(workDir, `m6-f1-host-${policy}.patch.yml`)
    const policyRows = [...rows]
    // F1 exercises the regular Ctrl+O owner for local Shell Cards. Fullscreen
    // Compact intentionally makes those cards click-owned instead.
    policyRows.splice(-1, 0,
      '- id: pi-tui-preferences',
      '  config:',
      `    localShellSandbox: ${policy}`,
      '    fullscreen: off',
    )
    policyRows.splice(-1, 0,
      '- id: split-process-host-work',
      '  config:',
      '    f1SettingsNamespace: pi-tui-preferences',
    )
    writeFileSync(path, policyRows.join('\n'), { mode: 0o600 })
    chmodSync(path, 0o600)
    return path
  }
  const policyPatches = options.shellPolicyPatches === true
    ? { bypassPatchPath: policyPatchPath('bypass'), sandboxPatchPath: policyPatchPath('sandbox') }
    : {}
  // T52: a profile-scoped override of the REAL `standard` preset. The
  // generated preset patch is the canonical plugin list; only the
  // `tool-ask-user` row switches to its official timed mode (1s foreground
  // window). The production preset itself is untouched.
  const standardPatch = parseYaml(readFileSync(join(SCRIPT_DIR, '..', '..', 'generated', 'dsh-presets', 'standard.patch.yml'), 'utf8'))
  const presetRow = standardPatch.find(entry => Array.isArray(entry.insert))?.insert?.find(entry => entry.id === 'preset-standard')
  assert(presetRow !== undefined && presetRow.config !== undefined, 'T52 the generated standard preset row is missing')
  const plugins = structuredClone(presetRow.config.plugins)
  const askRow = plugins.find(entry => entry.id === 'tool-ask-user')
  assert(askRow !== undefined, 'T52 the standard preset has no tool-ask-user row')
  askRow.config = { mode: 'timed', timeout: 1 }
  const timedPatchPath = join(workDir, 'm4-c1-work-timed.patch.yml')
  const basePatches = parseYaml(readFileSync(patchPath, 'utf8'))
  writeFileSync(timedPatchPath, JSON.stringify([
    ...basePatches,
    { id: 'preset-standard', config: { ...presetRow.config, plugins } },
  ], null, 2), { mode: 0o600 })
  chmodSync(timedPatchPath, 0o600)
  // Mark the isolated profile as already migrated so the F1 policy overlay
  // (a command-line config override on the canonical row) is not refused by
  // the Host migration barrier: a real migrated user profile carries marker 2.
  const seedMigratedPreferences = () => {
    const userPatch = join(profileDir, 'cordis.patch.yml')
    let rows = []
    if (existsSync(userPatch)) {
      try {
        const parsed = parseYaml(readFileSync(userPatch, 'utf8'))
        rows = Array.isArray(parsed) ? parsed : []
      } catch {
        rows = []
      }
    }
    if (rows.some(row => row !== null && typeof row === 'object' && row.id === 'pi-tui-preferences')) return
    rows.push({
      id: 'pi-tui-preferences',
      name: '@xmoon76/dsh-pi-tui/preferences',
      config: { legacySettingsMigrationVersion: 2 },
    })
    writeFileSync(userPatch, yamlStringify(rows), { mode: 0o600 })
  }
  return {
    fixturePath,
    patchPath,
    timedPatchPath,
    seedMigratedPreferences,
    ...(scopedMcpServerPath === undefined ? {} : { scopedMcpServerPath }),
    ...policyPatches,
  }
}

/** Read every host-workload fixture proof line (an absent file is simply empty). */
export function readC1WorkEvents(workRoot) {
  const path = join(workRoot, 'events.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

/** Wait for one fixture proof matching the predicate. */
export async function waitForC1WorkEvent(workRoot, predicate, label, timeoutMs = 60_000) {
  const started = Date.now()
  const deadline = started + timeoutMs
  while (Date.now() < deadline) {
    const event = readC1WorkEvents(workRoot).find(predicate)
    if (event !== undefined) return event
    await sleep(25)
  }
  throw new SplitSmokeWaitError('WAIT_TIMEOUT', {
    code: 'WORK_PROOF_WAIT_TIMEOUT',
    waitLabel: label,
    elapsedMs: Date.now() - started,
  })
}
