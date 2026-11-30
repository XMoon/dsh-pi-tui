/**
 * Headless tests for the `/model` inline-effort picker
 * (src/tui/pickers/model-picker.ts):
 * the pure directory projection, the immediate loading panel + in-place
 * hydration, the provider-grouped model list, the hidden description/id, the
 * per-model inline effort (`←`/`→`) and its submit payload, plus write
 * settlement, row budget, mouse parity and the approval/fullscreen lifecycle.
 * No second overlay is ever mounted.
 * @module @xmoon76/dsh-pi-tui/model-picker.test
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'
import { visibleWidth } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import {
  ModelPicker,
  modelIdentity,
  projectModelDirectory,
  type ModelApplyOutcome,
  type ModelPickerCurrent,
} from '../../src/tui/pickers/model-picker.ts'
import type { ModelDirectoryDto, ModelDirectoryModelDto, ModelSelectionDto } from '../../src/runtime/catalog-port.ts'
import type { TeamModeSnapshot, TeamModeWriteOutcome } from '../../src/runtime/team-mode-port.ts'
import type {
  ModelPickerTeamAdmission,
  ModelPickerTeamAttempt,
  ModelPickerTeamControl,
} from '../../src/app/command/model-presentation.ts'
import { currentPalette } from '../../src/tui/theme/runtime.ts'
import { runOwned, type OwnedTaskOptions } from '../../src/runtime/process/tasks.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

/** Every TuiApp started here is stopped after each test (single-live-TUI
 *  slot; see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const stripAnsi = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '')
const viewOf = (vt: VirtualTerminal): string => vt.getViewport().map(stripAnsi).join('\n')
const linesOf = (vt: VirtualTerminal): string[] => vt.getViewport().map(stripAnsi)
/** Viewport lines with the overlay frame's left border stripped, so a row's
 *  own prefix (`> `) is observable. */
const contentLinesOf = (vt: VirtualTerminal): string[] => linesOf(vt).map((line) => {
  const index = line.indexOf('│ ')
  return index === -1 ? line : line.slice(index + 2)
})
const selectedRow = (vt: VirtualTerminal): string | undefined => {
  // The search Input's own prompt is also `> `, and it is painted FIRST; the
  // LIST cursor is the next `> ` row after it.
  const rows = contentLinesOf(vt).filter(line => line.startsWith('> '))
  return rows[1] ?? rows[0]
}
const hexToRgb = (hex: string): number =>
  (parseInt(hex.slice(1, 3), 16) << 16) | (parseInt(hex.slice(3, 5), 16) << 8) | parseInt(hex.slice(5, 7), 16)
/** The terminal row of the first painted occurrence of `needle`. */
const rowOf = (vt: VirtualTerminal, needle: string): number => {
  const row = linesOf(vt).findIndex(line => line.includes(needle))
  assert.ok(row >= 0, `the frame must contain ${JSON.stringify(needle)}:\n${viewOf(vt)}`)
  return row
}
/** The terminal-CELL column of the first painted occurrence of `needle`. */
const cellIndexOf = (vt: VirtualTerminal, row: number, needle: string): number => {
  const plain = linesOf(vt)[row] ?? ''
  const index = plain.indexOf(needle)
  assert.ok(index >= 0, `row ${row} must contain ${JSON.stringify(needle)}:\n${plain}`)
  return visibleWidth(plain.slice(0, index))
}
const rowLine = (vt: VirtualTerminal, label: string): string | undefined =>
  contentLinesOf(vt).find(line => line.includes(label))
/** The Reasoning Effort strip line: wide `Reasoning Effort …` or compact
 *  `Effort: …`. Effort lives here, NEVER on a model row, in the new contract. */
const effortStripLine = (vt: VirtualTerminal): string | undefined =>
  contentLinesOf(vt).find(line => line.includes('Reasoning Effort') || line.includes('Effort:'))
/** The bracketed draft token of the wide effort strip, e.g. `[High]`. */
const effortDraft = (vt: VirtualTerminal): string | undefined => {
  const match = effortStripLine(vt)?.match(/\[[^\]]+\]/u)
  return match?.[0]
}
/** The effort strip line inside a bare `picker.render(width)` array. */
const effortLineOf = (lines: readonly string[]): string | undefined =>
  lines.find(line => line.includes('Reasoning Effort') || line.includes('Effort:'))

interface EffortShape {
  readonly id: string
  readonly name: string
  readonly description?: string
}

function model(id: string, overrides: {
  name?: string
  description?: string
  efforts?: readonly EffortShape[]
  defaultEffort?: string
} = {}): ModelDirectoryModelDto {
  return {
    id,
    name: overrides.name ?? id,
    ...(overrides.description === undefined ? {} : { description: overrides.description }),
    ...(overrides.efforts === undefined ? {} : {
      reasoning: {
        efforts: overrides.efforts.map(effort => ({ ...effort })),
        ...(overrides.defaultEffort === undefined ? {} : { defaultEffort: overrides.defaultEffort }),
      },
    }),
  }
}

function makeDirectory(input: {
  groups?: readonly { id: string; name: string; models: readonly ModelDirectoryModelDto[] }[]
  default?: ModelSelectionDto
  failures?: readonly { id: string; name: string; message: string }[]
} = {}): ModelDirectoryDto {
  return {
    default: input.default ?? { provider: 'p1', model: 'm1' },
    routableProviders: (input.groups ?? []).map(group => group.id),
    groups: input.groups ?? [],
    failures: input.failures ?? [],
  }
}

const TWO_PROVIDERS = makeDirectory({
  groups: [
    { id: 'openai', name: 'OpenAI', models: [model('shared-id', { name: 'Sol' }), model('gpt-pro', { name: 'Pro' })] },
    { id: 'anthropic', name: 'Anthropic', models: [model('shared-id', { name: 'Opus' })] },
  ],
  default: { provider: 'openai', model: 'gpt-pro' },
})

const EFFORT_DIRECTORY = makeDirectory({
  groups: [{
    id: 'p1',
    name: 'P1',
    models: [
      model('sol', { name: 'Sol', description: 'reasoning model', efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'XHigh' },
      ], defaultEffort: 'medium' }),
      model('plain', { name: 'Plain' }),
    ],
  }],
  default: { provider: 'p1', model: 'sol' },
})

const EIGHT_MODELS = makeDirectory({
  groups: [{ id: 'p1', name: 'P1', models: Array.from({ length: 8 }, (_, i) => model(`m${i}`, { name: `Model ${i}` })) }],
  default: { provider: 'p1', model: 'm0' },
})

// ── pure projection ──────────────────────────────────────────────────────

test('projection flattens provider groups and keeps duplicate ids as distinct identities', () => {
  const projection = projectModelDirectory(TWO_PROVIDERS, { provider: 'openai', model: 'shared-id' }, false)
  assert.deepEqual(projection.models.map(row => modelIdentity(row.providerId, row.modelId)), [
    'openai\u0000shared-id',
    'openai\u0000gpt-pro',
    'anthropic\u0000shared-id',
  ])
  const openaiRow = projection.models.find(row => row.providerId === 'openai' && row.modelId === 'shared-id')!
  const anthropicRow = projection.models.find(row => row.providerId === 'anthropic' && row.modelId === 'shared-id')!
  assert.equal(openaiRow.isCurrent, true, 'the current full identity is marked current')
  assert.equal(anthropicRow.isCurrent, false, 'the same model id under another provider must not be current')
  assert.deepEqual(projection.models.find(row => row.modelId === 'gpt-pro')!.efforts, [])
})

test('projection marks the directory default independently of current', () => {
  const projection = projectModelDirectory(TWO_PROVIDERS, { provider: 'openai', model: 'shared-id' }, false)
  const current = projection.models.find(row => row.modelId === 'shared-id' && row.providerId === 'openai')!
  const defaultRow = projection.models.find(row => row.modelId === 'gpt-pro')!
  assert.equal(current.isCurrent, true)
  assert.equal(current.isDefault, false)
  assert.equal(defaultRow.isCurrent, false)
  assert.equal(defaultRow.isDefault, true)
})

test('projection separates the current effort (badge) from the configured effort (inline seed)', () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('m1', { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }), model('m2', { efforts: [{ id: 'low', name: 'Low' }] })] }],
    default: { provider: 'p1', model: 'm1' },
  })
  const projection = projectModelDirectory(directory, { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, false)
  assert.equal(projection.models[0]!.currentEffort, 'high')
  assert.equal(projection.models[0]!.configuredEffort, 'high')
  assert.equal(projection.models[1]!.currentEffort, undefined, 'another model never takes the session effort')
  assert.equal(projection.models[1]!.configuredEffort, undefined)
})

test('a sessionless projection has a configured effort but never a current model', () => {
  const projection = projectModelDirectory(TWO_PROVIDERS, { provider: 'openai', model: 'gpt-pro' }, true)
  assert.ok(projection.models.every(row => !row.isCurrent), 'sessionless has no current')
  assert.equal(projection.models.find(row => row.modelId === 'gpt-pro')!.isDefault, true)
  assert.equal(projection.models.find(row => row.modelId === 'gpt-pro')!.configuredEffort, undefined)
})

test('projection maps provider failures to inert failure rows', () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('m1')] }],
    failures: [{ id: 'gw', name: 'Custom Gateway', message: 'connection refused' }],
  })
  const projection = projectModelDirectory(directory, undefined, false)
  assert.equal(projection.failures.length, 1)
  assert.equal(projection.failures[0]!.providerName, 'Custom Gateway')
  assert.equal(projection.failures[0]!.message, 'connection refused')
})

// ── fake Agent Team seam ─────────────────────────────────────────────────

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error?: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** One admitted team attempt whose `run()` records the write target and settles
 *  with either the queued manual/outcome value or a plain commit. */
class FakeTeamAttempt implements ModelPickerTeamAttempt {
  readonly enabled: boolean
  readonly confirmRequired: boolean
  private readonly team: FakeTeam
  runCalls = 0
  abandonCalls = 0

  constructor(team: FakeTeam, enabled: boolean, confirmRequired: boolean) {
    this.team = team
    this.enabled = enabled
    this.confirmRequired = confirmRequired
  }

  run(): Promise<TeamModeWriteOutcome> {
    this.runCalls += 1
    this.team.setEnabledCalls.push(this.enabled)
    return this.team.consumeRun(this.enabled)
  }

  abandon(): void {
    this.abandonCalls += 1
  }
}

/** A tiny in-memory {@link ModelPickerTeamControl}: holds a snapshot, records
 *  `begin()` admissions and `run()` write targets, fans listeners out on every
 *  snapshot change, and returns chosen admissions. A committed run reflects the
 *  new value in the snapshot (so a fresh read proves it). */
class FakeTeam implements ModelPickerTeamControl {
  snapshot: TeamModeSnapshot
  beginCalls = 0
  readonly setEnabledCalls: boolean[] = []
  readonly attempts: FakeTeamAttempt[] = []
  nextConfirmRequired = false
  nextRefusal: string | undefined
  private readonly listeners = new Set<() => void>()
  private readonly runQueue: Array<{ deferred?: Deferred<TeamModeWriteOutcome>; outcome?: TeamModeWriteOutcome }> = []

  constructor(snapshot: TeamModeSnapshot) {
    this.snapshot = snapshot
  }

  read(): TeamModeSnapshot {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  emit(): void {
    for (const listener of [...this.listeners]) listener()
  }

  setSnapshot(next: TeamModeSnapshot): void {
    this.snapshot = next
    this.emit()
  }

  /** Queue a manually-resolved run: the attempt's `run()` awaits the returned
   *  deferred, so a test can settle WHEN it wants. */
  queueManualRun(): Deferred<TeamModeWriteOutcome> {
    const handle = deferred<TeamModeWriteOutcome>()
    this.runQueue.push({ deferred: handle })
    return handle
  }

  queueOutcome(outcome: TeamModeWriteOutcome): void {
    this.runQueue.push({ outcome })
  }

  begin(): ModelPickerTeamAdmission {
    this.beginCalls += 1
    if (this.nextRefusal !== undefined) {
      const reason = this.nextRefusal
      this.nextRefusal = undefined
      return { kind: 'refused', reason }
    }
    const enabled = this.snapshot.kind === 'ready' ? !this.snapshot.enabled : true
    const attempt = new FakeTeamAttempt(this, enabled, this.nextConfirmRequired)
    this.nextConfirmRequired = false
    this.attempts.push(attempt)
    return { kind: 'admitted', attempt }
  }

  async consumeRun(enabled: boolean): Promise<TeamModeWriteOutcome> {
    const entry = this.runQueue.shift()
    const outcome = entry?.deferred !== undefined
      ? await entry.deferred.promise
      : entry?.outcome ?? { kind: 'committed' as const }
    if (outcome.kind === 'committed') {
      const history = this.snapshot.kind === 'ready' ? this.snapshot.modelRequestHistory : 'none'
      this.snapshot = { kind: 'ready', enabled, modelRequestHistory: history }
      this.emit()
    }
    return outcome
  }
}

// ── component harness ────────────────────────────────────────────────────

interface HarnessOptions {
  directory?: ModelDirectoryDto
  current?: ModelPickerCurrent
  sessionless?: boolean
  /** Mount WITHOUT hydrating (the loading state). */
  loading?: boolean
  /** Mount the picker on the fullscreen (alt) screen — the only screen that
   *  dispatches pointer events to overlays. */
  fullscreen?: boolean
  apply?: (selection: ModelSelectionDto) => Promise<ModelApplyOutcome> | ModelApplyOutcome
  outcome?: ModelApplyOutcome
  /** The fake Team control; `false` mounts WITHOUT a Team seam (the row then
   *  reports a truthful unavailable). Defaults to a ready, saved-OFF control. */
  team?: FakeTeam | false
  /** Terminal size (defaults to 80×24). */
  columns?: number
  rows?: number
  /** The presentation currentness predicate (the production PiTui adapter
   *  forwards the command's `request.isCurrent`). */
  isCurrent?: () => boolean
}

interface Harness {
  vt: VirtualTerminal
  app: TuiApp
  picker: ModelPicker
  team: FakeTeam | undefined
  applied: ModelSelectionDto[]
  closeCount: () => number
  close: () => void
  hydrate: (directory: ModelDirectoryDto, current?: ModelPickerCurrent) => void
}

async function openPicker(options: HarnessOptions): Promise<Harness> {
  const vt = new VirtualTerminal(options.columns ?? 80, options.rows ?? 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  if (options.fullscreen === true) app.setFullscreen(true)
  const applied: ModelSelectionDto[] = []
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const team = options.team === false
    ? undefined
    : options.team ?? new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  let closeCount = 0
  const picker = new ModelPicker({
    subject: { sessionless: options.sessionless ?? false },
    apply: (selection) => {
      applied.push(selection)
      return options.apply === undefined ? options.outcome ?? 'committed' : options.apply(selection)
    },
    requestRender: () => app.requestRender(),
    ...(options.isCurrent === undefined ? {} : { isCurrent: options.isCurrent }),
    close: () => { closeCount += 1; closer() },
    runOwned: <T>(label: string, task: () => T | Promise<T>, ownedOptions: Omit<OwnedTaskOptions<T>, 'diag' | 'sessionId'>) => {
      runOwned(label, task, { ...ownedOptions, diag })
    },
    ...(team === undefined ? {} : { team }),
    // Wire the independent OFF confirmation seat through the real TuiApp seam:
    // its write/read stay the fake Team's, so the seat can outlive the picker.
    openTeamDisableConfirmation: (request) => app.openTeamDisableConfirmation(request),
  })
  let closer: () => void = () => {}
  closer = app.openModelPicker(picker)
  if (options.loading !== true) {
    picker.setDirectory({
      directory: options.directory ?? EFFORT_DIRECTORY,
      current: options.current,
    })
  }
  await vt.waitForRender()
  return {
    vt,
    app,
    picker,
    team,
    applied,
    closeCount: () => closeCount,
    close: () => closer(),
    hydrate: (directory, current) => picker.setDirectory({ directory, current }),
  }
}

const ENTER = '\r'
const RIGHT = '\x1b[C'
const LEFT = '\x1b[D'
const DOWN = '\x1b[B'
const UP = '\x1b[A'

// ── loading + hydration ──────────────────────────────────────────────────

test('the picker opens immediately in a Loading state, before the directory settles', async () => {
  const h = await openPicker({ loading: true })
  const view = viewOf(h.vt)
  assert.ok(view.includes('Models'), `the panel must mount immediately:\n${view}`)
  assert.ok(view.includes('Loading models…'), `the loading empty state must render:\n${view}`)
  assert.equal(h.applied.length, 0)
  h.app.stop()
})

test('hydration keeps a query typed while loading, in the SAME overlay', async () => {
  const h = await openPicker({ loading: true })
  h.vt.sendInput('plain') // type while the directory is still loading
  await h.vt.waitForRender()
  h.hydrate(EFFORT_DIRECTORY, { provider: 'p1', model: 'sol' })
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(view.includes('Plain'), `the query must filter the hydrated list:\n${view}`)
  assert.ok(!view.includes('Sol'), `the query must survive hydration:\n${view}`)
  assert.ok(!view.includes('Loading models…'), 'the loading state must be replaced')
  h.app.stop()
})

test('loading: Enter and effort keys are inert (no write) and Esc closes', async () => {
  const h = await openPicker({ loading: true })
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT)
  h.vt.sendInput(LEFT)
  // VirtualTerminal dispatches synchronously; the loading guard returns before runOwned.
  assert.deepEqual(h.applied, [], 'no write may be dispatched before hydration')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'Esc closes the loading panel')
  h.vt.sendInput(ENTER)
  // A closed picker is disposed; the synchronous input guard owns this no-write fact.
  assert.deepEqual(h.applied, [], 'a closed loading panel must stay inert')
  h.app.stop()
})

test('a failed directory read becomes an in-panel error state, not a second overlay', async () => {
  const h = await openPicker({ loading: true })
  h.picker.setLoadError('connection refused')
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(view.includes('Model catalog unavailable'), `the error state must render in the same panel:\n${view}`)
  assert.ok(view.includes('connection refused'), `the failure detail must render:\n${view}`)
  // §12.2 role 16: only the failure WORD is `error`; the placeholder wrapper
  // (and the transport detail) keep the ordinary `textMuted` ink.
  const failureRow = rowOf(h.vt, 'Model catalog unavailable')
  assert.equal(h.vt.getCellFgRgb(failureRow, cellIndexOf(h.vt, failureRow, 'Model catalog unavailable')), hexToRgb(currentPalette.error),
    `the failure word is painted error:\n${viewOf(h.vt)}`)
  assert.equal(h.vt.getCellFgRgb(failureRow, cellIndexOf(h.vt, failureRow, 'connection refused')), hexToRgb(currentPalette.textMuted),
    `the failure detail keeps the placeholder ink:\n${viewOf(h.vt)}`)
  h.vt.sendInput(ENTER)
  // setLoadError clears modelRows; activateModel returns synchronously before runOwned.
  assert.deepEqual(h.applied, [], 'Enter on the error state must be inert')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1)
  h.app.stop()
})

test('a settled empty catalog says No models available', async () => {
  const h = await openPicker({ loading: true })
  h.hydrate(makeDirectory({ groups: [], failures: [], default: { provider: 'p', model: 'm' } }))
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('No models available'), `empty catalog message:\n${viewOf(h.vt)}`)
  const emptyRow = rowOf(h.vt, 'No models available')
  assert.equal(h.vt.getCellFgRgb(emptyRow, cellIndexOf(h.vt, emptyRow, 'No models available')), hexToRgb(currentPalette.textMuted),
    `an ordinary empty message keeps the placeholder ink:\n${viewOf(h.vt)}`)
  h.app.stop()
})

// ── Models view ──────────────────────────────────────────────────────────

test('opens directly on the grouped model list with no provider navigation step', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'openai', model: 'shared-id' } })
  const view = viewOf(h.vt)
  assert.ok(view.includes('OpenAI') && view.includes('Anthropic'), `both provider groups must render:\n${view}`)
  assert.ok(view.includes('Sol') && view.includes('Opus'), `models must be visible without Entering a provider:\n${view}`)
  h.app.stop()
})

test('the initial selection is the full current identity, not a same-id other provider', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'anthropic', model: 'shared-id' } })
  const selected = selectedRow(h.vt)
  assert.ok(selected?.includes('Opus'), `the Anthropic row must be selected, got: ${selected}`)
  h.app.stop()
})

test('current and default badges are independent, using the full identity', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'openai', model: 'shared-id' } })
  assert.ok(rowLine(h.vt, 'Sol')?.includes('[current]'), viewOf(h.vt))
  assert.ok(rowLine(h.vt, 'Pro')?.includes('[default]'), viewOf(h.vt))
  assert.ok(!rowLine(h.vt, 'Opus')?.includes('[current]'), 'the duplicate-id row must not be current')
  h.app.stop()
})

test('the real /model frame paints the §12.2 overlay roles (cursor, title, count, group, chips)', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'openai', model: 'shared-id' } })
  // Role 1 title (bold `textStrong`) and role 12 count (`textMuted`), right
  // aligned on the SAME row — not a title suffix.
  const titleRow = rowOf(h.vt, 'Models')
  assert.equal(h.vt.getCellFgRgb(titleRow, cellIndexOf(h.vt, titleRow, 'Models')), hexToRgb(currentPalette.textStrong),
    `the title is role 1 bold textStrong:\n${viewOf(h.vt)}`)
  assert.equal(h.vt.getCellFgRgb(titleRow, cellIndexOf(h.vt, titleRow, '3/3')), hexToRgb(currentPalette.textMuted),
    `the right-aligned count is role 12 textMuted:\n${viewOf(h.vt)}`)
  // Role 5 group header: label `textDim`, count `textMuted`.
  const groupRow = rowOf(h.vt, 'OpenAI')
  assert.equal(h.vt.getCellFgRgb(groupRow, cellIndexOf(h.vt, groupRow, 'OpenAI')), hexToRgb(currentPalette.textDim),
    `the group label is role 5 textDim:\n${viewOf(h.vt)}`)
  assert.equal(h.vt.getCellFgRgb(groupRow, cellIndexOf(h.vt, groupRow, '·')), hexToRgb(currentPalette.textMuted),
    `the group count is textMuted:\n${viewOf(h.vt)}`)
  // Role 6 cursor glyph `primary` on the selected row.
  const selectedSol = rowOf(h.vt, 'Sol')
  assert.equal(h.vt.getCellFgRgb(selectedSol, cellIndexOf(h.vt, selectedSol, '>')), hexToRgb(currentPalette.primary),
    `the selection cursor glyph is role 6 primary:\n${viewOf(h.vt)}`)
  // The state chip keeps `textMuted` in BOTH selection states.
  assert.equal(h.vt.getCellFgRgb(selectedSol, cellIndexOf(h.vt, selectedSol, '[current]')), hexToRgb(currentPalette.textMuted),
    `the [current] chip stays textMuted on the SELECTED row:\n${viewOf(h.vt)}`)
  const unselectedPro = rowOf(h.vt, 'Pro')
  assert.equal(h.vt.getCellFgRgb(unselectedPro, cellIndexOf(h.vt, unselectedPro, '[default]')), hexToRgb(currentPalette.textMuted),
    `the [default] chip stays textMuted on the unselected row:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('model description and id detail are NOT rendered, but the id stays searchable', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('gpt-5.6-sol', { name: 'Sol', description: 'a hidden reasoning model description' })] }],
    default: { provider: 'p1', model: 'gpt-5.6-sol' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'gpt-5.6-sol' } })
  const view = viewOf(h.vt)
  assert.ok(view.includes('Sol'), view)
  assert.ok(!view.includes('a hidden reasoning model description'), `the model description must be hidden:\n${view}`)
  assert.ok(!view.includes('gpt-5.6-sol'), `the model id must not render as a detail:\n${view}`)
  h.vt.sendInput('gpt-5.6-sol')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Sol'), `the id must still be searchable:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('the frame height is constant as the cursor moves across different models', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('a', { name: 'Alpha', description: 'a very long description that would otherwise wrap and grow the row significantly' }),
      model('b', { name: 'Beta', description: 'short' }),
    ] }],
    default: { provider: 'p1', model: 'a' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'a' } })
  const before = linesOf(h.vt).length
  h.vt.sendInput(DOWN)
  await h.vt.waitForRender()
  assert.equal(linesOf(h.vt).length, before, `the frame height must not change with the selection:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('search covers model name/id and provider name/id', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'openai', model: 'shared-id' } })
  h.vt.sendInput('opus')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Opus') && !viewOf(h.vt).includes('Sol'), `name search:\n${viewOf(h.vt)}`)
  for (let i = 0; i < 4; i += 1) h.vt.sendInput('\x7f')
  h.vt.sendInput('gpt-pro')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Pro') && !viewOf(h.vt).includes('Opus'), `id search:\n${viewOf(h.vt)}`)
  for (let i = 0; i < 7; i += 1) h.vt.sendInput('\x7f')
  h.vt.sendInput('anthropic')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Opus') && !viewOf(h.vt).includes('Sol'), `provider search:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('zero-result navigation is a no-op and the no-match state renders', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'openai', model: 'shared-id' } })
  h.vt.sendInput('zzzz')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('No matching models'), viewOf(h.vt))
  h.vt.sendInput(DOWN)
  h.vt.sendInput(UP)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('No matching models'))
  h.app.stop()
})

test('provider failure rows are searchable, inert and show their message on selection', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('m1', { name: 'Sol' })] }],
    failures: [{ id: 'gw', name: 'Custom Gateway', message: 'connection refused' }],
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm1' } })
  assert.ok(viewOf(h.vt).includes('Custom Gateway'), viewOf(h.vt))
  h.vt.sendInput(DOWN)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('connection refused'), `failure detail:\n${viewOf(h.vt)}`)
  h.vt.sendInput(ENTER)
  // Failure rows are absent from modelRows, so activateModel has no apply producer.
  assert.deepEqual(h.applied, [], 'a failure row must never submit')
  h.app.stop()
})

test('multiple provider failures collapse into one Unavailable section', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('m1', { name: 'Sol' })] }],
    failures: [
      { id: 'ga', name: 'Gateway A', message: 'a down' },
      { id: 'gb', name: 'Gateway B', message: 'b down' },
    ],
    default: { provider: 'p1', model: 'm1' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm1' } })
  const lines = contentLinesOf(h.vt)
  assert.equal(lines.filter(line => line.includes('Unavailable · 2')).length, 1, viewOf(h.vt))
  h.app.stop()
})

// ── inline effort ────────────────────────────────────────────────────────

test('the effort strip seeds from the configured/current explicit effort', async () => {
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'sol', reasoningEffort: 'high' },
  })
  assert.equal(effortDraft(h.vt), '[High]', `the strip must seed the configured effort:\n${viewOf(h.vt)}`)
  assert.match(effortStripLine(h.vt)!, /Low\s+Medium\s+\[High\]\s+XHigh/u)
  h.app.stop()
})

test('a sessionless effort strip seeds from the global default, with no current badge', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('sol', { name: 'Sol', efforts: [
      { id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' },
    ], defaultEffort: 'medium' })] }],
    default: { provider: 'p1', model: 'sol', reasoningEffort: 'high' },
  })
  const h = await openPicker({
    directory,
    current: { provider: 'p1', model: 'sol', reasoningEffort: 'high' },
    sessionless: true,
  })
  const sol = rowLine(h.vt, 'Sol')!
  assert.ok(!sol.includes('[current]'), `sessionless must not show a current chip: ${sol}`)
  assert.equal(effortDraft(h.vt), '[High]', `the global default effort must seed the strip: ${effortStripLine(h.vt)}`)
  h.app.stop()
})

test('a non-current model seeds its own default effort, never the Session effort', async () => {
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'plain' },
  })
  h.vt.sendInput(UP) // select Sol (the effort model; current is Plain)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[Medium]', `Sol must use its own default (medium): ${effortStripLine(h.vt)}`)
  assert.ok(!rowLine(h.vt, 'Sol')?.includes('[current]'), 'a non-current model must not be current')
  h.vt.sendInput(DOWN) // select Plain (no reasoning metadata)
  await h.vt.waitForRender()
  assert.ok(effortStripLine(h.vt)?.includes('No reasoning effort'), `a no-effort model has no candidates: ${effortStripLine(h.vt)}`)
  h.app.stop()
})

test('a model without a concrete default shows provider default', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('nodefault', { name: 'No Default', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] })] }],
    default: { provider: 'p1', model: 'nodefault' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'nodefault' } })
  assert.equal(effortDraft(h.vt), '[Default]', viewOf(h.vt))
  h.vt.sendInput(ENTER) // focus: provider default is a real candidate
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [], 'focusing must not write')
  assert.ok(viewOf(h.vt).includes('←→ effort'), 'the effort zone owns the keys')
  h.vt.sendInput(ENTER) // commit
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'nodefault' }], 'provider default must omit reasoningEffort')
  h.app.stop()
})

test('Enter focuses the effort strip; ←/→ cycles it and wraps', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  assert.equal(effortDraft(h.vt), '[Medium]', viewOf(h.vt))
  h.vt.sendInput(ENTER) // first Enter: focus the effort, NO write
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [], 'the first Enter must not write')
  assert.ok(viewOf(h.vt).includes('←→ effort'), `the effort zone must own the keys: ${viewOf(h.vt)}`)
  assert.equal(effortDraft(h.vt), '[Medium]')
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[High]', `→ High:\n${viewOf(h.vt)}`)
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[XHigh]', `→ XHigh:\n${viewOf(h.vt)}`)
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[Low]', `→ wraps to Low:\n${viewOf(h.vt)}`)
  h.vt.sendInput(LEFT)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[XHigh]', `← wraps back to XHigh:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('the effort focus is the SAME single view; Esc backs out, a second Esc closes', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(!view.includes('Models ›'), `there must be no Efforts view header:
${view}`)
  assert.ok(view.includes('Models'), view)
  assert.equal(h.closeCount(), 0, 'no write, no close on focus')
  assert.ok(view.includes('←→ effort'), 'the effort zone owns the keys')
  h.vt.sendInput('\x1b') // Esc: back to model mode
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0, 'Esc from effort focus must not close')
  assert.ok(!viewOf(h.vt).includes('←→ effort'), `back to the model-mode hint:
${viewOf(h.vt)}`)
  assert.equal(effortDraft(h.vt), '[Medium]', 'the draft is kept')
  h.vt.sendInput('\x1b') // Esc: close
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'the second Esc closes')
  h.app.stop()
})

test('per-model effort draft is retained across model moves', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus Sol
  h.vt.sendInput(RIGHT) // medium -> high
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b') // back to model mode
  await h.vt.waitForRender()
  h.vt.sendInput(DOWN) // move to Plain
  await h.vt.waitForRender()
  assert.ok(effortStripLine(h.vt)?.includes('No reasoning effort'), `Plain has no effort: ${effortStripLine(h.vt)}`)
  h.vt.sendInput(UP) // back to Sol
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[High]', `Sol's picker-local effort must persist:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('effort draft uses the full (provider, model) identity', async () => {
  const directory = makeDirectory({
    groups: [
      { id: 'p1', name: 'One', models: [model('m', { name: 'P1 Model', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' })] },
      { id: 'p2', name: 'Two', models: [model('m', { name: 'P2 Model', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' })] },
    ],
    default: { provider: 'p1', model: 'm' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm' } })
  h.vt.sendInput(ENTER) // focus p1
  h.vt.sendInput(RIGHT) // p1 -> high
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[High]', viewOf(h.vt))
  h.vt.sendInput('\x1b') // leave effort mode
  await h.vt.waitForRender()
  h.vt.sendInput(DOWN) // move to P2 Model
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[Low]', `the same-id other provider keeps its own value:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('the second Enter commits the model with its currently displayed effort', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus
  h.vt.sendInput(RIGHT) // medium -> high
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [], 'focusing/cycling must not write')
  h.vt.sendInput(ENTER) // commit
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'sol', reasoningEffort: 'high' }])
  h.app.stop()
})

test('Enter on a no-effort model commits immediately in ONE step', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'plain' } })
  h.vt.sendInput(ENTER)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'plain' }])
  h.app.stop()
})


// ── settlement / lifecycle ───────────────────────────────────────────────

for (const outcome of ['rejected', 'cancelled', 'unsupported'] as const) {
  test(`a ${outcome} write keeps the picker usable`, async () => {
    const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'plain' }, outcome })
    h.vt.sendInput(ENTER)
    await h.vt.waitForRender()
    assert.deepEqual(h.applied, [{ provider: 'p1', model: 'plain' }])
    assert.equal(h.closeCount(), 0, `a ${outcome} write must not dismiss the overlay`)
    assert.ok(!viewOf(h.vt).includes('Selecting'), `the selecting state must clear:\n${viewOf(h.vt)}`)
    h.app.stop()
  })
}

// The failure kind that arrives AFTER the `Selecting…` frame has painted must
// still repaint the list (a delayed settle must not leave Selecting… stuck).
for (const outcome of ['rejected', 'cancelled', 'unsupported'] as const) {
  test(`a delayed ${outcome} settlement repaints the list after Selecting…`, async () => {
    let resolveOutcome!: (value: ModelApplyOutcome) => void
    const deferredOutcome = new Promise<ModelApplyOutcome>((resolve) => { resolveOutcome = resolve })
    const h = await openPicker({
      directory: EIGHT_MODELS,
      current: { provider: 'p1', model: 'm0' },
      apply: () => deferredOutcome,
    })
    h.vt.sendInput(ENTER)
    await h.vt.waitForRender()
    assert.ok(viewOf(h.vt).includes('Selecting'), `Selecting must be painted first:\n${viewOf(h.vt)}`)
    resolveOutcome(outcome)
    await h.vt.waitForRender()
    assert.ok(!viewOf(h.vt).includes('Selecting'), `the failure must not leave Selecting… painted:\n${viewOf(h.vt)}`)
    assert.ok(viewOf(h.vt).includes('Models'), `the list must be restored:\n${viewOf(h.vt)}`)
    assert.equal(h.closeCount(), 0)
    h.app.stop()
  })
}

test('an indeterminate write dismisses the overlay', async () => {
  const h = await openPicker({ directory: EIGHT_MODELS, current: { provider: 'p1', model: 'm0' }, outcome: 'indeterminate' })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1)
  h.app.stop()
})

test('a mounted superseded write retires its own panel instead of stranding Selecting…', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'plain' }, outcome: 'superseded' })
  h.vt.sendInput(ENTER)
  // The outcome settles through runOwned's promise reactions; one real frame
  // covers those microtasks and the renderer's bounded paint window.
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'a superseded op retires its exact panel')
  assert.ok(!viewOf(h.vt).includes('Selecting'), `a superseded op must not strand Selecting…:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a second Enter while selecting does not dispatch a duplicate write', async () => {
  let resolveOutcome!: (outcome: ModelApplyOutcome) => void
  const deferredOutcome = new Promise<ModelApplyOutcome>((resolve) => { resolveOutcome = resolve })
  const h = await openPicker({ directory: EIGHT_MODELS, current: { provider: 'p1', model: 'm0' }, apply: () => deferredOutcome })
  h.vt.sendInput(ENTER)
  h.vt.sendInput(ENTER)
  assert.equal(h.applied.length, 1)
  resolveOutcome('committed')
  await h.vt.waitForRender()
  h.app.stop()
})

test('externally disposing the picker fences a late settlement from acting', async () => {
  let resolveOutcome!: (outcome: ModelApplyOutcome) => void
  const deferredOutcome = new Promise<ModelApplyOutcome>((resolve) => { resolveOutcome = resolve })
  const h = await openPicker({ directory: EIGHT_MODELS, current: { provider: 'p1', model: 'm0' }, apply: () => deferredOutcome })
  h.vt.sendInput(ENTER)
  h.picker.dispose()
  resolveOutcome('committed')
  // Disposal has no repaint signal; one renderer window lets the owned result
  // settle before the no-close assertion without inventing an operation timer.
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0, 'teardown is not a user choice')
  h.app.stop()
})

test('a late hydration on a disposed picker is a no-op', async () => {
  const h = await openPicker({ loading: true })
  h.picker.dispose()
  h.hydrate(EFFORT_DIRECTORY, { provider: 'p1', model: 'sol' })
  await h.vt.waitForRender()
  assert.ok(!viewOf(h.vt).includes('Sol'), `a disposed picker must not hydrate:\n${viewOf(h.vt)}`)
  h.app.stop()
})

// ── budget / mouse / overlay lifecycle ───────────────────────────────────

test('the picker reflows to a short terminal without losing the selected model', async () => {
  const h = await openPicker({ directory: EIGHT_MODELS, current: { provider: 'p1', model: 'm7' } })
  h.vt.resize(80, 8)
  await h.vt.waitForRender()
  const lines = linesOf(h.vt)
  assert.ok(lines.length <= 8, `frame must fit the terminal, got ${lines.length}`)
  assert.ok(lines.some(line => line.includes('Model 7')), `selected model must stay visible:\n${viewOf(h.vt)}`)
  h.app.stop()
})

function mouse(type: 'press' | 'click', x: number, y: number, width = 80, height = 24): import('@xmoon76/pi-tui').TuiMouseEvent {
  return {
    type,
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    ...(type === 'click' ? { clickCount: 1 } : {}),
  }
}

function sgrPress(vt: VirtualTerminal, col: number, row: number): void {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}

function sgrRelease(vt: VirtualTerminal, col: number, row: number): void {
  vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}

function clickVisibleText(h: Harness, needle: string): void {
  const row = rowOf(h.vt, needle)
  const start = cellIndexOf(h.vt, row, needle)
  const col = start + Math.floor(visibleWidth(needle) / 2)
  sgrPress(h.vt, col, row)
  sgrRelease(h.vt, col, row)
}

test('mounted Fullscreen SGR completes the model effort draft and commit journey', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  const initialHints = linesOf(h.vt).filter(line => line.includes('Tab Team') || line.includes('Type to filter') || line.includes('navigate'))
  assert.equal(initialHints.length, 1, `the model surface paints its own footer once:\n${viewOf(h.vt)}`)
  clickVisibleText(h, 'Sol')
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [], 'opening the selected reasoning model does not apply it')
  assert.ok(viewOf(h.vt).includes('Select [Enter]'), `Effort mode advertises the existing Select action:\n${viewOf(h.vt)}`)
  clickVisibleText(h, 'High')
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [], 'the Effort candidate click only changes the local draft')
  clickVisibleText(h, 'Select [Enter]')
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'sol', reasoningEffort: 'high' }])
  assert.equal(h.closeCount(), 1)
  h.app.stop()
})

test('a painted model Enter action replays the selected model semantic path', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  clickVisibleText(h, 'Effort [Enter]')
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [], 'model Enter first enters Effort without writing')
  assert.ok(viewOf(h.vt).includes('Select [Enter]'), viewOf(h.vt))
  clickVisibleText(h, 'Select [Enter]')
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'sol', reasoningEffort: 'medium' }])
  h.app.stop()
})

test('painted Back and Close use the current Esc ladder and never apply a model', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  clickVisibleText(h, 'Back [Esc]')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0)
  clickVisibleText(h, 'Close [Esc]')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1)
  assert.deepEqual(h.applied, [])
  h.app.stop()
})

test('a model action press cannot commit after resize or keyboard selection change', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  let row = rowOf(h.vt, 'Effort [Enter]')
  let col = cellIndexOf(h.vt, row, 'Effort [Enter]') + 2
  sgrPress(h.vt, col, row)
  h.vt.resize(60, 24)
  sgrRelease(h.vt, col, row)
  assert.deepEqual(h.applied, [], 'a release against resized geometry is inert')
  await h.vt.waitForRender()
  row = rowOf(h.vt, 'Effort [Enter]')
  col = cellIndexOf(h.vt, row, 'Effort [Enter]') + 2
  sgrPress(h.vt, col, row)
  h.vt.sendInput(DOWN)
  await h.vt.waitForRender()
  sgrRelease(h.vt, col, row)
  assert.deepEqual(h.applied, [], 'a selection change revokes the pending action intent')
  h.app.stop()
})

test('a mouse click submits a model with no effort in one action', async () => {
  const pending = deferred<ModelApplyOutcome>()
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'plain' }, fullscreen: true, apply: () => pending.promise })
  const row = rowOf(h.vt, 'Select [Enter]')
  const col = cellIndexOf(h.vt, row, 'Select [Enter]') + 2
  clickVisibleText(h, 'Select [Enter]')
  sgrPress(h.vt, col, row)
  sgrRelease(h.vt, col, row)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'plain' }], 'an in-flight apply cannot be repeated')
  await h.vt.waitForRender()
  assert.doesNotMatch(viewOf(h.vt), /Select \[Enter\]|Close \[Esc\]/u, 'Selecting advertises no false commit/cancel')
  pending.resolve('rejected')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0, 'a rejected apply retains the picker')
  clickVisibleText(h, 'Close [Esc]')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1)
  h.app.stop()
})

test('a sessionless pending default save closes from its painted Close span only', async () => {
  const pending = deferred<ModelApplyOutcome>()
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'plain' },
    sessionless: true,
    fullscreen: true,
    apply: () => pending.promise,
  })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Selecting'), viewOf(h.vt))
  assert.ok(viewOf(h.vt).includes('Close [Esc]'), viewOf(h.vt))
  // Only the complete Close span is a target: the Selecting body is inert.
  const bodyRow = rowOf(h.vt, 'Selecting')
  sgrPress(h.vt, 5, bodyRow)
  sgrRelease(h.vt, 5, bodyRow)
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0, 'a body press during the pending save is inert')
  clickVisibleText(h, 'Close [Esc]')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'the painted Close span closes the pending presentation')
  assert.equal(h.applied.length, 1, 'closing never dispatches another save')
  h.app.stop()
})

test('the sessionless pending Close survives the 44x20 frame and completes by pointer only', async () => {
  const pending = deferred<ModelApplyOutcome>()
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'plain' },
    sessionless: true,
    fullscreen: true,
    columns: 44,
    rows: 20,
    apply: () => pending.promise,
  })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(view.includes('Selecting'), `the pending frame stays visible at 44x20:\n${view}`)
  assert.ok(view.includes('Close [Esc]'), `the exit bar is not dropped or truncated:\n${view}`)
  clickVisibleText(h, 'Close [Esc]')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'the complete narrow Close span is a pointer target')
  pending.resolve('rejected')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'the late settlement never reopens or closes again')
  h.app.stop()
})

function modelMountStub(body: string, onFirstFocus?: () => void): {
  readonly body: string
  focused: boolean
  readonly disposedCount: number
  render(): string[]
  invalidate(): void
  setMaxRows(): void
  dispose(): void
} {
  let focusedValue = false
  let disposed = 0
  return {
    body,
    get focused() { return focusedValue },
    set focused(value: boolean) {
      const was = focusedValue
      focusedValue = value
      if (value && !was) onFirstFocus?.()
    },
    get disposedCount() { return disposed },
    render: () => [body],
    invalidate: () => {},
    setMaxRows: () => {},
    dispose: () => { disposed += 1 },
  }
}

test('a newer /model panel mounted from a synchronous focus callback wins the mount window', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  let panelB: ReturnType<typeof modelMountStub> | undefined
  let closerB: (() => void) | undefined
  const panelA = modelMountStub('A-model-mount-body', () => {
    if (panelB !== undefined) return
    panelB = modelMountStub('B-model-mount-body')
    closerB = app.openModelPicker(panelB)
  })
  const closerA = app.openModelPicker(panelA)
  await vt.waitForRender()
  assert.ok(viewOf(vt).includes('B-model-mount-body'), `the newer mount must own the surface:\n${viewOf(vt)}`)
  assert.ok(!viewOf(vt).includes('A-model-mount-body'), `the retired mount must leave no ghost:\n${viewOf(vt)}`)
  assert.equal(panelA.disposedCount, 1, 'the superseded mount disposes its own panel exactly once')
  assert.equal(panelB?.focused, true, 'the newer mount owns the live focused seat')
  closerA() // the stale mount's closer must be inert for the newer owner
  await vt.waitForRender()
  assert.ok(viewOf(vt).includes('B-model-mount-body'),
    `the retired mount's closer must not retire the newer owner:\n${viewOf(vt)}`)
  closerB?.()
  closerB?.() // idempotent: a repeated close never double-disposes or resurrects
  await vt.waitForRender()
  assert.ok(!viewOf(vt).includes('B-model-mount-body'), 'the current closer closes its own panel')
  assert.ok(!viewOf(vt).includes('A-model-mount-body'), 'the retired mount never resurfaces')
  assert.equal(panelB?.disposedCount, 1, 'the newer panel is disposed exactly once')
  const panelC = modelMountStub('C-model-after-close-body')
  const closerC = app.openModelPicker(panelC)
  await vt.waitForRender()
  assert.ok(viewOf(vt).includes('C-model-after-close-body'), `the slot stays usable after the window:\n${viewOf(vt)}`)
  closerC()
  await vt.waitForRender()
  assert.equal(panelC.disposedCount, 1, 'the follow-up mount closes exactly once')
  app.dispose()
})

test('a throw after a synchronous newer /model mount leaves the newer panel live', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  let panelB: ReturnType<typeof modelMountStub> | undefined
  let closerB: (() => void) | undefined
  const panelA = modelMountStub('A-model-throw-body', () => {
    if (panelB !== undefined) return
    panelB = modelMountStub('B-model-survives-body')
    closerB = app.openModelPicker(panelB)
    throw new Error('model mount focus failure')
  })
  assert.throws(() => app.openModelPicker(panelA), /model mount focus failure/u)
  await vt.waitForRender()
  assert.ok(viewOf(vt).includes('B-model-survives-body'),
    `the newer mount survives the failed older mount:\n${viewOf(vt)}`)
  assert.ok(!viewOf(vt).includes('A-model-throw-body'), `the failed mount leaves no ghost:\n${viewOf(vt)}`)
  assert.equal(panelB?.focused, true, 'the newer mount keeps the focused seat')
  closerB?.()
  await vt.waitForRender()
  assert.ok(!viewOf(vt).includes('B-model-survives-body'), 'the surviving panel closes normally')
  assert.ok(!viewOf(vt).includes('A-model-throw-body'), 'the failed mount never resurfaces')
  app.dispose()
})

test('a newer /model panel mounted from a synchronous remount callback keeps its slots', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  let panelB: ReturnType<typeof modelMountStub> | undefined
  let closerB: (() => void) | undefined
  let rowsCalls = 0
  let reenter = false
  const panelA = modelMountStub('A-model-remount-body')
  const gatedA = {
    ...panelA,
    setMaxRows: () => {
      rowsCalls += 1
      if (!reenter || rowsCalls < 2 || panelB !== undefined) return
      panelB = modelMountStub('B-model-remount-body')
      closerB = app.openModelPicker(panelB)
    },
  }
  const closerA = app.openModelPicker(gatedA)
  await vt.waitForRender()
  assert.ok(viewOf(vt).includes('A-model-remount-body'), viewOf(vt))
  reenter = true
  app.setFullscreen(true)
  await vt.waitForRender()
  await vt.waitForRender()
  assert.ok(viewOf(vt).includes('B-model-remount-body'),
    `the newer remount must own the surface:\n${viewOf(vt)}`)
  assert.ok(!viewOf(vt).includes('A-model-remount-body'),
    `the superseded remount must leave no ghost:\n${viewOf(vt)}`)
  closerA() // the retired mount's closer must be inert
  await vt.waitForRender()
  assert.ok(viewOf(vt).includes('B-model-remount-body'),
    `the retired mount's closer must not retire the newer owner:\n${viewOf(vt)}`)
  closerB?.()
  await vt.waitForRender()
  assert.ok(!viewOf(vt).includes('B-model-remount-body'), 'the surviving panel closes normally')
  assert.equal(panelB?.disposedCount, 1)
  app.dispose()
})

test('the publication stale-retirement closes only a picker whose subject is no longer current', async () => {
  let current = true
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'plain' },
    isCurrent: () => current,
  })
  h.app.retireStaleModelPicker()
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0, 'a still-current panel is retained')
  current = false
  h.app.retireStaleModelPicker()
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'the exact stale panel is closed on the publication seam')
  current = true
  h.app.retireStaleModelPicker()
  assert.equal(h.closeCount(), 1, 'the already closed panel is idempotent')
  h.app.stop()
})

test('a stale closer from a replaced panel never closes its successor', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'plain' } })
  const staleClose = h.close
  const next = new ModelPicker({
    subject: { sessionless: false },
    apply: () => 'committed',
    requestRender: () => h.app.requestRender(),
    isCurrent: () => true,
    close: () => {},
    runOwned: () => {},
  })
  h.app.openModelPicker(next)
  next.setDirectory({ directory: EIGHT_MODELS, current: { provider: 'p1', model: 'm0' } })
  await h.vt.waitForRender()
  staleClose()
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Model 0'), `the successor must stay open:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('loading, error, no-match and failure rows publish only a mouse Close action', async () => {
  for (const state of ['loading', 'error', 'empty', 'no-match', 'failure'] as const) {
    const h = await openPicker({ loading: true, fullscreen: true, team: false })
    if (state === 'error') h.picker.setLoadError('directory refused')
    else if (state === 'empty') h.hydrate(makeDirectory())
    else if (state === 'failure') h.hydrate(makeDirectory({ failures: [{ id: 'bad', name: 'Bad', message: 'unreadable' }] }))
    else if (state === 'no-match') {
      h.hydrate(EFFORT_DIRECTORY)
      h.vt.sendInput('nothing-matches')
    }
    await h.vt.waitForRender()
    assert.doesNotMatch(viewOf(h.vt), /Select \[Enter\]|Effort \[Enter\]|Tab Team/u, state)
    clickVisibleText(h, 'Close [Esc]')
    await h.vt.waitForRender()
    assert.equal(h.closeCount(), 1, state)
    assert.deepEqual(h.applied, [], state)
    h.app.dispose()
  }
})

test('Team mouse recovery distinguishes Retry from read-only Recheck and keeps the OFF confirmation seat', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  team.queueOutcome({ kind: 'rejected', reason: 'refused before dispatch' })
  const h = await openPicker({ fullscreen: true, team })
  clickVisibleText(h, 'On')
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 1)
  assert.match(viewOf(h.vt), /Retry \[Enter\]/u)
  team.queueOutcome({ kind: 'indeterminate', reason: 'connection lost' })
  clickVisibleText(h, 'Retry [Enter]')
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 2)
  assert.deepEqual(team.setEnabledCalls, [true, true])
  assert.doesNotMatch(viewOf(h.vt), /Retry \[Enter\]/u)
  clickVisibleText(h, 'Recheck [R]')
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 2, 'Recheck is a read, never another admission')
  assert.deepEqual(team.setEnabledCalls, [true, true], 'Recheck sends no duplicate write')
  clickVisibleText(h, 'Back [Esc]')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0)
  clickVisibleText(h, 'Close [Esc]')
  await h.vt.waitForRender()
  h.app.dispose()

  const on = new FakeTeam({ kind: 'ready', enabled: true, modelRequestHistory: 'recorded' })
  on.nextConfirmRequired = true
  const off = await openPicker({ fullscreen: true, team: on })
  clickVisibleText(off, 'Off')
  await off.vt.waitForRender()
  assert.match(viewOf(off.vt), /Disable Agent Team/u)
  assert.deepEqual(on.setEnabledCalls, [], 'the OFF seat remains an independent confirmation')
  off.vt.sendInput('\x1b')
  await off.vt.waitForRender()
  assert.deepEqual(on.setEnabledCalls, [])
  off.app.dispose()
})

test('a model bar press survives a pure repaint but is revoked by filter, hydration, phase and focus changes', async () => {
  const h = await openPicker({ fullscreen: true })
  const pressAction = (): { row: number; col: number } => {
    const row = rowOf(h.vt, 'Effort [Enter]')
    const col = cellIndexOf(h.vt, row, 'Effort [Enter]') + 3
    sgrPress(h.vt, col, row)
    return { row, col }
  }
  for (const change of ['query', 'directory', 'team', 'focus'] as const) {
    const target = pressAction()
    if (change === 'query') {
      h.vt.sendInput('s')
      h.vt.sendInput('\x7f')
    } else if (change === 'directory') h.hydrate(EFFORT_DIRECTORY)
    else if (change === 'team') h.team!.setSnapshot({ kind: 'ready', enabled: true, modelRequestHistory: 'none' })
    else {
      h.picker.focused = false
      h.picker.focused = true
    }
    await h.vt.waitForRender()
    sgrRelease(h.vt, target.col, target.row)
    assert.doesNotMatch(viewOf(h.vt), /Back \[Esc\]/u, `${change}: the stale press cannot enter Effort`)
    assert.deepEqual(h.applied, [], change)
  }
  const target = pressAction()
  h.app.requestRender()
  await h.vt.waitForRender()
  sgrRelease(h.vt, target.col, target.row)
  await h.vt.waitForRender()
  assert.match(viewOf(h.vt), /Back \[Esc\]/u, 'a pure repaint retains a valid press')
  h.app.stop()
})

test('model bars keep whole actions across widths and reject separators, crossed spans and dropped controls', async () => {
  for (const [columns, rows] of [[44, 20], [64, 20], [72, 24], [88, 28], [44, 8]] as const) {
    const h = await openPicker({ fullscreen: true, columns, rows })
    const row = rowOf(h.vt, 'Effort [Enter]')
    const enterCol = cellIndexOf(h.vt, row, 'Effort [Enter]')
    const closeCol = cellIndexOf(h.vt, row, 'Close [Esc]')
    sgrRelease(h.vt, enterCol, row)
    sgrPress(h.vt, enterCol, row)
    sgrRelease(h.vt, closeCol, row)
    sgrPress(h.vt, enterCol + visibleWidth('Effort [Enter]') + 1, row)
    sgrRelease(h.vt, enterCol + visibleWidth('Effort [Enter]') + 1, row)
    assert.deepEqual(h.applied, [])
    assert.equal(h.closeCount(), 0)
    clickVisibleText(h, 'Effort [Enter]')
    await h.vt.waitForRender()
    assert.match(viewOf(h.vt), /Back \[Esc\]/u, `${columns}x${rows}`)
    clickVisibleText(h, 'Back [Esc]')
    await h.vt.waitForRender()
    clickVisibleText(h, 'Close [Esc]')
    await h.vt.waitForRender()
    assert.equal(h.closeCount(), 1)
    h.app.dispose()
  }
  const h = await openPicker({ fullscreen: true })
  h.picker.setMaxRows(1)
  assert.deepEqual(h.picker.render(44).map(stripAnsi), ['  Close [Esc]'], 'one row retains only the safe exit')
  h.picker.setMaxRows(20)
  assert.match(h.picker.render(20).map(stripAnsi).at(-1)!, /Close \[Esc\]/u)
  assert.doesNotMatch(h.picker.render(20).map(stripAnsi).at(-1)!, /Effort \[Enter\]/u)
  const clipped = h.picker.render(6).map(stripAnsi)
  h.picker.handleMouse(mouse('press', 3, clipped.length - 1, 6))
  h.picker.handleMouse(mouse('click', 3, clipped.length - 1, 6))
  assert.equal(h.closeCount(), 0, 'a truncated escape has no hit')
  h.app.dispose()
})

test('a directory refresh that retires the effort-bound model keeps a mouse-operable Close', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  h.hydrate(makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('other', { name: 'Other', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'other' },
  }))
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.match(view, /Close \[Esc\]/u, `the transition keeps a pointer exit:\n${view}`)
  assert.doesNotMatch(view, /Select \[Enter\]|Effort \[Enter\]/u, `no hidden replacement commit is advertised:\n${view}`)
  clickVisibleText(h, 'Close [Esc]')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'the pointer can leave the swallowed transition')
  assert.deepEqual(h.applied, [], 'leaving the transition commits no model')
  h.app.stop()
})

test('a body pointer press releases the refresh transition and restores the normal pointer ladder', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  h.hydrate(makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('other', { name: 'Other', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'other' },
  }))
  await h.vt.waitForRender()
  assert.match(viewOf(h.vt), /Close \[Esc\]/u)
  clickVisibleText(h, 'Other')
  await h.vt.waitForRender()
  assert.match(viewOf(h.vt), /Select \[Enter\] · Back \[Esc\]/u,
    `a deliberate body press releases the transition and opens the selected model's effort:\n${viewOf(h.vt)}`)
  clickVisibleText(h, 'Back [Esc]')
  await h.vt.waitForRender()
  assert.match(viewOf(h.vt), /Close \[Esc\]/u, `Back returns to the model list:\n${viewOf(h.vt)}`)
  clickVisibleText(h, 'Close [Esc]')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1)
  assert.deepEqual(h.applied, [], 'the pointer ladder never commits the replacement model')
  h.app.stop()
})

test('an approval over the picker restores the picker and its physical focus', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput('sol')
  await h.vt.waitForRender()
  void h.app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command' })
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Approve bash?'), viewOf(h.vt))
  h.vt.sendInput('y')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Models'), `the picker must be restored:\n${viewOf(h.vt)}`)
  assert.notEqual(h.app.focusedComponentForTest(), h.app.seatEditorForTest().component,
    'the restored picker must hold PHYSICAL focus')
  h.app.stop()
})

test('a Save Location prompt suspends the picker and restores it on settle', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const pending = h.app.askSaveLocation(
    { title: 'Save session archive', filename: 'archive.tar', initialDirectory: './' },
    { resolveDirectory: input => input, isDirectory: () => true, targetExists: () => false, complete: async () => [] },
  )
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Save session archive'), viewOf(h.vt))
  assert.ok(!viewOf(h.vt).includes('Models'), `the picker must be suspended:\n${viewOf(h.vt)}`)
  h.vt.sendInput('\x1b')
  assert.deepEqual(await pending, { kind: 'cancelled' })
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Models'), `the picker must be restored:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a fullscreen swap remounts the SAME picker with its query and effort draft intact', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  h.vt.sendInput('sol') // filter the list to Sol
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER) // focus Sol's effort
  h.vt.sendInput(RIGHT) // medium -> high
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b') // back to model mode
  await h.vt.waitForRender()
  assert.ok(!viewOf(h.vt).includes('Plain'), `the query must filter before the swap:\n${viewOf(h.vt)}`)
  h.app.setFullscreen(false)
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(view.includes('Models'), `the picker must survive the swap:\n${view}`)
  assert.equal(effortDraft(h.vt), '[High]', `the effort draft must survive:\n${view}`)
  assert.ok(!view.includes('Plain'), `the query must survive the swap:\n${view}`)
  assert.notEqual(h.app.focusedComponentForTest(), h.app.seatEditorForTest().component,
    'the remounted picker must hold PHYSICAL focus')
  h.app.stop()
})

test('a query typed while loading survives a fullscreen migration and hydration', async () => {
  const h = await openPicker({ loading: true, fullscreen: true })
  h.vt.sendInput('plain') // type while the directory is still loading
  await h.vt.waitForRender()
  h.app.setFullscreen(false)
  await h.vt.waitForRender()
  h.hydrate(EFFORT_DIRECTORY, { provider: 'p1', model: 'sol' })
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(view.includes('Plain'), `the loading query must survive migration + hydration:\n${view}`)
  assert.ok(!view.includes('Sol'), `the migrated query must still filter:\n${view}`)
  h.app.stop()
})

test('a fullscreen swap while LOADING hydrates the migrated picker in place', async () => {
  const h = await openPicker({ loading: true, fullscreen: true })
  assert.ok(viewOf(h.vt).includes('Loading models…'), viewOf(h.vt))
  h.app.setFullscreen(false)
  await h.vt.waitForRender()
  h.hydrate(EFFORT_DIRECTORY, { provider: 'p1', model: 'sol' })
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Sol'), `the migrated picker must hydrate:\n${viewOf(h.vt)}`)
  assert.ok(!viewOf(h.vt).includes('Loading models…'), viewOf(h.vt))
  h.app.stop()
})

test('mounting a new picker supersedes the previous one (no lingering overlay)', async () => {
  const h = await openPicker({ loading: true })
  const second = new ModelPicker({
    subject: { sessionless: false },
    apply: () => 'committed',
    requestRender: () => h.app.requestRender(),
    close: () => {},
    runOwned: <T>(_label: string, task: () => T | Promise<T>, _options: Omit<OwnedTaskOptions<T>, 'diag' | 'sessionId'>) => { void task() },
  })
  h.app.openModelPicker(second)
  second.setDirectory({ directory: TWO_PROVIDERS, current: { provider: 'openai', model: 'shared-id' } })
  await h.vt.waitForRender()
  assert.equal(h.picker.isDisposed(), true, 'the previous picker must be disposed on supersession')
  assert.ok(viewOf(h.vt).includes('Sol'), `the new picker must own the surface:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a hidden model description is NOT searchable', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('a', { name: 'Alpha', description: 'zebra-unique-token' }), model('b', { name: 'Beta' })] }],
    default: { provider: 'p1', model: 'a' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'a' } })
  h.vt.sendInput('zebra-unique-token')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('No matching models'),
    `a hidden description must not be searchable:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('an approval over a LOADING picker hydrates and restores it', async () => {
  const h = await openPicker({ loading: true })
  void h.app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command' })
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Approve bash?'), viewOf(h.vt))
  assert.ok(!viewOf(h.vt).includes('Models'), `the loading picker must be suspended:\n${viewOf(h.vt)}`)
  // The directory settles WHILE the approval covers the picker.
  h.hydrate(EFFORT_DIRECTORY, { provider: 'p1', model: 'sol' })
  h.vt.sendInput('y') // settle the approval
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Sol'), `the restored picker must show the loaded models:\n${viewOf(h.vt)}`)
  assert.ok(!viewOf(h.vt).includes('Loading models…'), viewOf(h.vt))
  h.app.stop()
})

test('loading: Enter and effort keys are inert (there is no effort to focus)', async () => {
  const h = await openPicker({ loading: true })
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT)
  h.vt.sendInput(LEFT)
  // With no hydrated row, synchronous key dispatch never reaches runOwned.
  assert.deepEqual(h.applied, [], 'a loading picker must not write')
  assert.ok(viewOf(h.vt).includes('Loading models…'), viewOf(h.vt))
  h.app.stop()
})

test('plain Left/Right move the search cursor (loaded)', async () => {
  // §5: the picker must not steal the text-cursor keys from the Input.
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput('abcd')
  await h.vt.waitForRender()
  h.vt.sendInput(LEFT)
  h.vt.sendInput(LEFT)
  h.vt.sendInput('X')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('abXcd'), `Left must move the search cursor:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('plain Left/Right never change the effort', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  assert.equal(effortDraft(h.vt), '[Medium]', viewOf(h.vt))
  h.vt.sendInput(RIGHT)
  h.vt.sendInput(LEFT)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[Medium]', `Left/Right must not change the effort:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('plain Left/Right move the search cursor while loading', async () => {
  const h = await openPicker({ loading: true })
  h.vt.sendInput('abcd')
  await h.vt.waitForRender()
  h.vt.sendInput(LEFT)
  h.vt.sendInput(LEFT)
  h.vt.sendInput('X')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('abXcd'), `Left must edit while loading too:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a delayed thrown write repaints the list after Selecting…', async () => {
  let rejectOutcome!: (error: unknown) => void
  const deferredOutcome = new Promise<ModelApplyOutcome>((_resolve, reject) => { rejectOutcome = reject })
  const h = await openPicker({
    directory: EIGHT_MODELS,
    current: { provider: 'p1', model: 'm0' },
    apply: () => deferredOutcome,
  })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Selecting'), `Selecting must be painted first:\n${viewOf(h.vt)}`)
  rejectOutcome(new Error('transport exploded'))
  await h.vt.waitForRender()
  assert.ok(!viewOf(h.vt).includes('Selecting'), `the error must clear Selecting…:\n${viewOf(h.vt)}`)
  assert.ok(viewOf(h.vt).includes('Models'), `the list must be restored:\n${viewOf(h.vt)}`)
  h.app.stop()
})

// ── preserved mouse stale-geometry + tiny-grant contracts (round-1 → round-2)

test('a tiny 80x6 terminal keeps the Team row and footer inside the frame (no half-cut strip)', async () => {
  const h = await openPicker({ directory: EIGHT_MODELS, current: { provider: 'p1', model: 'm0' } })
  h.vt.resize(80, 6)
  await h.vt.waitForRender()
  assert.ok(linesOf(h.vt).length <= 6, `frame must fit the terminal:\n${viewOf(h.vt)}`)
  // The composed strips are whole rows: at a grant below FIXED_ROWS+2 the
  // overlay keeps the actionable Team row + the footer, never a cut chip.
  assert.ok(rowLine(h.vt, 'Agent Team') !== undefined, `the Team row must stay inside:\n${viewOf(h.vt)}`)
  assert.ok(rowLine(h.vt, 'Close [Esc]') !== undefined, `the exit action must stay inside:\n${viewOf(h.vt)}`)
  assert.ok(rowLine(h.vt, 'Tab Team') === undefined, `hidden model rows have no browsing hint:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('short row grants do not advertise model commits whose content rows are hidden', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  for (const grant of [2, 3, 4, 5]) {
    h.picker.setMaxRows(grant)
    let lines = h.picker.render(72).map(stripAnsi)
    assert.ok(lines.length <= grant)
    assert.ok(lines.at(-1)?.includes('Close [Esc]'))
    assert.doesNotMatch(lines.at(-1)!, /Effort \[Enter\]|Select \[Enter\]|Tab Team/u)

    h.picker.handleInput(ENTER)
    lines = h.picker.render(72).map(stripAnsi)
    assert.ok(lines.at(-1)?.includes('Back [Esc]'))
    assert.doesNotMatch(lines.at(-1)!, /Select \[Enter\]/u, 'no hidden effort value can be committed')
    h.picker.handleInput('\x1b')
    h.picker.handleInput('\t')
    lines = h.picker.render(72).map(stripAnsi)
    assert.match(lines.at(-1)!, /Toggle \[Enter\].*Back \[Esc\]/u, 'the visible Team row keeps its own action')
    assert.doesNotMatch(lines.at(-1)!, /Tab model/u, 'no hint points to a hidden model list')
    h.picker.handleInput('\x1b')
  }
  assert.deepEqual(h.applied, [])
  h.app.stop()
})

test('a mouse click before the post-resize repaint is rejected by the geometry fence', async () => {
  const h = await openPicker({ directory: EIGHT_MODELS, current: { provider: 'p1', model: 'm0' }, fullscreen: true })
  const row = linesOf(h.vt).findIndex(line => line.includes('Model 3'))
  assert.ok(row >= 0, `Model 3 must be painted before the resize:\n${viewOf(h.vt)}`)
  h.vt.resize(60, 24)
  // Send the press+click IMMEDIATELY (no waitForRender): the frame geometry
  // changed since the last paint, so the stale hit map must reject it.
  h.vt.sendInput(`\x1b[<0;5;${row + 1}M`)
  h.vt.sendInput(`\x1b[<0;5;${row + 1}m`)
  assert.deepEqual(h.applied, [], `a stale-geometry click must be rejected:\n${viewOf(h.vt)}`)
  await h.vt.waitForRender()
  const repaintedRow = linesOf(h.vt).findIndex(line => line.includes('Model 3'))
  assert.ok(repaintedRow >= 0)
  h.vt.sendInput(`\x1b[<0;5;${repaintedRow + 1}M`)
  h.vt.sendInput(`\x1b[<0;5;${repaintedRow + 1}m`)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'm3' }],
    `a fresh post-resize click must apply:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a resize that does not change the clamped overlay geometry still fences stale mouse', async () => {
  // 80 -> 90 keeps the /model overlay clamped at width 72 / maxHeight 24, so
  // only the raw terminal dimensions distinguish the geometry.
  const h = await openPicker({ directory: EIGHT_MODELS, current: { provider: 'p1', model: 'm0' }, fullscreen: true })
  const row = linesOf(h.vt).findIndex(line => line.includes('Model 3'))
  assert.ok(row >= 0)
  h.vt.resize(90, 24)
  h.vt.sendInput(`\x1b[<0;20;${row + 1}M`)
  h.vt.sendInput(`\x1b[<0;20;${row + 1}m`)
  assert.deepEqual(h.applied, [], `a capped-geometry stale click must be rejected:\n${viewOf(h.vt)}`)
  await h.vt.waitForRender()
  const repaintedRow = linesOf(h.vt).findIndex(line => line.includes('Model 3'))
  assert.ok(repaintedRow >= 0)
  h.vt.sendInput(`\x1b[<0;20;${repaintedRow + 1}M`)
  h.vt.sendInput(`\x1b[<0;20;${repaintedRow + 1}m`)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'm3' }],
    `a fresh click after the capped resize must apply:\n${viewOf(h.vt)}`)
  h.app.stop()
})

// ── preserved presentation/coverage contracts (round-1 → round-2) ────────

test('an unlisted current model selects nothing wrongly and never fakes a catalog row', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'ghost', model: 'shared-id' } })
  assert.ok(!viewOf(h.vt).includes('ghost'), `no fabricated current row:\n${viewOf(h.vt)}`)
  const selected = selectedRow(h.vt)
  assert.ok(selected?.includes('Sol'), `the first catalog row wins: ${selected}`)
  assert.ok(!selected!.includes('[current]'), 'an unmatched current must not chip a catalog row as current')
  h.app.stop()
})

test('clearing the query restores the full list', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'openai', model: 'shared-id' } })
  h.vt.sendInput('opus')
  await h.vt.waitForRender()
  assert.ok(!viewOf(h.vt).includes('Sol'))
  for (let i = 0; i < 4; i += 1) h.vt.sendInput('\x7f')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Sol') && viewOf(h.vt).includes('Opus'), `clear must restore:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('search matches a provider display name and a provider id independently', async () => {
  const directory = makeDirectory({
    groups: [
      { id: 'gw-42', name: 'Custom Gateway', models: [model('m1', { name: 'Sol' })] },
      { id: 'anthropic', name: 'Anthropic', models: [model('m2', { name: 'Opus' })] },
    ],
    default: { provider: 'gw-42', model: 'm1' },
  })
  const h = await openPicker({ directory, current: { provider: 'gw-42', model: 'm1' } })
  h.vt.sendInput('custom') // display name only (the id is `gw-42`)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Sol') && !viewOf(h.vt).includes('Opus'), `display-name search:\n${viewOf(h.vt)}`)
  for (let i = 0; i < 6; i += 1) h.vt.sendInput('\x7f')
  h.vt.sendInput('gw-42') // provider id only (the name is `Custom Gateway`)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Sol') && !viewOf(h.vt).includes('Opus'), `provider-id search:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a current model that is also the default shows [current] [default] and its effort in the strip', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('sol', { name: 'Sol', efforts: [
      { id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' },
    ], defaultEffort: 'medium' })] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol', reasoningEffort: 'medium' } })
  assert.ok(rowLine(h.vt, 'Sol')?.includes('[current] [default]'),
    `the row keeps only the state chips:\n${viewOf(h.vt)}`)
  assert.ok(!rowLine(h.vt, 'Sol')?.includes('effort'), `the row must not carry effort:\n${viewOf(h.vt)}`)
  assert.equal(effortDraft(h.vt), '[Medium]', `the strip carries the effort:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a click on a failure diagnostic detail row is inert', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('m1', { name: 'Sol' })] }],
    failures: [{ id: 'gw', name: 'Custom Gateway', message: 'connection refused' }],
    default: { provider: 'p1', model: 'm1' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm1' } })
  h.vt.sendInput(DOWN) // highlight the failure row so its diagnostic detail expands
  await h.vt.waitForRender()
  const rendered = h.picker.render(72).map(stripAnsi)
  const detail = rendered.findIndex(line => line.includes('connection refused'))
  assert.ok(detail >= 0, `failure detail missing:\n${rendered.join('\n')}`)
  assert.equal(h.picker.handleMouse(mouse('press', 5, detail, 72, 24)), undefined,
    'a press on the inert failure detail row must be rejected')
  h.app.stop()
})

test('focus reaches the active search Input (CURSOR_MARKER)', async () => {
  const { CURSOR_MARKER } = await import('@xmoon76/pi-tui')
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.picker.focused = true
  assert.ok(h.picker.render(72).join('\n').includes(CURSOR_MARKER),
    'the focused picker must emit the hardware cursor marker')
  h.app.stop()
})

// ── restored baseline lifecycle/identity regressions (§38) ───────────────

test('closing the picker while suspended does not resurrect it when the prompt settles', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const pending = h.app.askSaveLocation(
    { title: 'Save session archive', filename: 'archive.tar', initialDirectory: './' },
    { resolveDirectory: input => input, isDirectory: () => true, targetExists: () => false, complete: async () => [] },
  )
  await h.vt.waitForRender()
  assert.ok(!viewOf(h.vt).includes('Models'), `the picker must be suspended:\n${viewOf(h.vt)}`)
  h.close() // programmatic close of the suspended overlay
  h.vt.sendInput('\x1b') // cancel the save-location prompt
  assert.deepEqual(await pending, { kind: 'cancelled' })
  await h.vt.waitForRender()
  assert.ok(!viewOf(h.vt).includes('Models'), `a closed picker must not be resurrected:\n${viewOf(h.vt)}`)
  assert.equal(h.closeCount(), 0, 'the programmatic app-level close is not the picker user-close path')
  h.app.stop()
})

test('an approval over the picker survives fullscreen migration in the same stack order', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  h.vt.sendInput('sol')
  await h.vt.waitForRender()
  void h.app.showApprovalPrompt({ toolName: 'bash', reason: 'run a command' })
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Approve bash?'), `approval must be visible:\n${viewOf(h.vt)}`)
  assert.ok(!viewOf(h.vt).includes('Models'), `the picker must be suspended beneath:\n${viewOf(h.vt)}`)
  h.app.setFullscreen(false)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Approve bash?'), `the approval must survive the swap:\n${viewOf(h.vt)}`)
  assert.ok(!viewOf(h.vt).includes('Models'), `the picker must stay suspended after the swap:\n${viewOf(h.vt)}`)
  h.vt.sendInput('y') // settle the approval
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Models'), `the migrated picker must be restored:\n${viewOf(h.vt)}`)
  assert.ok(!viewOf(h.vt).includes('Approve bash?'), 'the approval must be gone')
  h.app.stop()
})

test('the migratable picker is disposed exactly once on close', async () => {
  const h = await openPicker({ directory: TWO_PROVIDERS, current: { provider: 'openai', model: 'shared-id' }, fullscreen: true })
  let disposals = 0
  const original = h.picker.dispose.bind(h.picker)
  h.picker.dispose = () => { disposals += 1; original() }
  h.app.setFullscreen(false)
  await h.vt.waitForRender()
  assert.equal(disposals, 0, 'a screen swap must not dispose the retained picker')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(disposals, 1, 'the final close disposes exactly once')
  h.app.stop()
})

test('providers sharing a display name keep separate sections, and a provider named Unavailable is isolated', async () => {
  const directory = makeDirectory({
    groups: [
      { id: 'p1', name: 'Same', models: [model('m', { name: 'One' })] },
      { id: 'p2', name: 'Same', models: [model('m', { name: 'Two' })] },
      { id: 'p3', name: 'Unavailable', models: [model('x', { name: 'Real' })] },
    ],
    failures: [{ id: 'gw', name: 'Unavailable', message: 'connection refused' }],
    default: { provider: 'p1', model: 'm' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm' } })
  const lines = contentLinesOf(h.vt)
  assert.equal(lines.filter(line => line.includes('Same · 1')).length, 2,
    `two providers named "Same" must keep two sections:\n${viewOf(h.vt)}`)
  assert.equal(lines.filter(line => line.includes('Unavailable · 1')).length, 2,
    `a provider named "Unavailable" must not merge with the failure section:\n${viewOf(h.vt)}`)
  assert.ok(lines.some(line => line.includes('One')) && lines.some(line => line.includes('Two')),
    `both same-name providers' models must render:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a no-effort model has no effort focus and commits in one Enter', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(DOWN) // move to Plain (no reasoning metadata)
  await h.vt.waitForRender()
  assert.ok(effortStripLine(h.vt)?.includes('No reasoning effort'), `Plain has no effort candidates:\n${viewOf(h.vt)}`)
  assert.ok(!viewOf(h.vt).includes('←→ effort'), `a no-effort model has no effort focus:\n${viewOf(h.vt)}`)
  h.vt.sendInput(RIGHT)
  h.vt.sendInput(LEFT)
  await h.vt.waitForRender()
  assert.ok(effortStripLine(h.vt)?.includes('No reasoning effort'),
    `←/→ must not invent an effort on a no-effort model:\n${viewOf(h.vt)}`)
  h.vt.sendInput(ENTER)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'plain' }], 'one Enter commits, omitting reasoningEffort')
  h.app.stop()
})

// ── round-3: narrow layout / wrap / effort name / width safety ────────────

const LAYOUT_DIRECTORY = makeDirectory({
  groups: [{
    id: 'p1',
    name: 'OpenAI',
    models: [
      model('sol', { name: 'GPT-5.6 Sol', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }),
      model('plain', { name: 'Plain Model' }),
    ],
  }],
  default: { provider: 'p1', model: 'sol' },
})

const renderAt = (h: Harness, width: number): string[] => h.picker.render(width).map(stripAnsi)

test('the /model selected row is role 8 textStrong and the effort strip keeps its own inks', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('sol', { name: 'Sol', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' }),
    ] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol' } })
  const selectedSol = rowOf(h.vt, 'Sol')
  // Role 8: the selected row's LABEL is bold `textStrong` (only the cursor
  // glyph is `primary`).
  assert.equal(h.vt.getCellFgRgb(selectedSol, cellIndexOf(h.vt, selectedSol, 'Sol')), hexToRgb(currentPalette.textStrong),
    `the selected row label is role 8 textStrong:\n${viewOf(h.vt)}`)
  // The effort strip paints the DRAFT token textStrong and every NON-draft
  // candidate label the quieter textDim ink.
  const stripRow = rowOf(h.vt, 'Reasoning Effort')
  assert.equal(h.vt.getCellFgRgb(stripRow, cellIndexOf(h.vt, stripRow, 'Low')), hexToRgb(currentPalette.textDim),
    `a non-draft effort candidate keeps textDim:\n${viewOf(h.vt)}`)
  assert.equal(h.vt.getCellFgRgb(stripRow, cellIndexOf(h.vt, stripRow, '[High]')), hexToRgb(currentPalette.textStrong),
    `the draft effort token is textStrong when unfocused:\n${viewOf(h.vt)}`)
  assert.ok(rowLine(h.vt, 'Sol')?.includes('[current] [default]'),
    `the row keeps only the state chips:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a normal-width badge row stays on one line', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const lines = renderAt(h, 72)
  assert.ok(lines.some(line => line.includes('GPT-5.6 Sol') && line.includes('[current] [default]')),
    `must stay single-line at 72:\n${lines.join('\n')}`)
  h.app.stop()
})

test('the badge wraps exactly when label + badge no longer fit (no width threshold)', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const badge = '[current] [default]'
  const exact = 2 + visibleWidth('GPT-5.6 Sol') + 2 + visibleWidth(badge)
  const fits = renderAt(h, exact)
  assert.ok(fits.some(line => line.includes('GPT-5.6 Sol') && line.includes(badge)),
    `width ${exact} must be single-line:\n${fits.join('\n')}`)
  const wrapped = renderAt(h, exact - 1)
  assert.ok(wrapped.some(line => line.includes('GPT-5.6 Sol')), `identity must survive:\n${wrapped.join('\n')}`)
  assert.ok(!wrapped.some(line => line.includes('GPT-5.6 Sol') && line.includes('current')),
    `width ${exact - 1} must wrap the badge:\n${wrapped.join('\n')}`)
  assert.ok(wrapped.some(line => line.includes('current')), `the badge must still render:\n${wrapped.join('\n')}`)
  h.app.stop()
})

test('an ultra-narrow row keeps the model identity before the badge', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const lines = renderAt(h, 26)
  assert.ok(lines.some(line => line.includes('GPT-5.6 Sol')), `identity must never disappear:\n${lines.join('\n')}`)
  // The chosen effort lives on the strip, not the row; the state chips wrap to
  // an inert second row and never share the truncated identity row.
  assert.ok(lines.some(line => line.includes('[current]') || line.includes('[default]')),
    `the state chips must survive:\n${lines.join('\n')}`)
  assert.ok(!lines.some(line => line.includes('GPT-5.6 Sol') && line.includes('[current]')),
    `identity and badge must not share the truncated row:\n${lines.join('\n')}`)
  assert.ok(effortLineOf(lines)?.includes('Effort: High'), `the effort lives on the strip:\n${lines.join('\n')}`)
  h.app.stop()
})

test('a row without a badge stays on one line even when narrow', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const lines = renderAt(h, 26)
  const plain = lines.findIndex(line => line.includes('Plain Model'))
  assert.ok(plain >= 0, lines.join('\n'))
  assert.ok(!(lines[plain + 1] ?? '').includes('effort'), `no phantom badge row:\n${lines.join('\n')}`)
  h.app.stop()
})

test('effort cycling never toggles a row between one and two lines', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('sol', { name: 'Sol', efforts: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'Extraordinarily Long Effort Name' },
    ], defaultEffort: 'a' })] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol', reasoningEffort: 'a' } })
  // The chips-only row has a fixed height regardless of the effort strip, so
  // cycling the strip's draft can never change the physical row count.
  const before = renderAt(h, 20)
  const heightBefore = before.length
  assert.ok(before.some(line => line.includes('Sol')), before.join('\n'))
  h.vt.sendInput(ENTER) // focus the effort, then cycle to the long label
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  const after = renderAt(h, 20)
  assert.equal(after.length, heightBefore, `cycling must not change the frame height:\n${after.join('\n')}`)
  assert.ok(after.some(line => line.includes('Sol')), after.join('\n'))
  h.app.stop()
})

test('a narrow wrapped row still renders under an active search', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput('sol')
  await h.vt.waitForRender()
  const lines = renderAt(h, 26)
  assert.ok(lines.some(line => line.includes('GPT-5.6 Sol')), lines.join('\n'))
  assert.ok(!lines.some(line => line.includes('Plain')), lines.join('\n'))
  h.app.stop()
})

test('Enter focuses the effort even with an active query, and the query survives', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput('sol')
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), `the effort zone must own the keys:\n${viewOf(h.vt)}`)
  assert.equal(effortDraft(h.vt), '[High]', viewOf(h.vt))
  assert.ok(viewOf(h.vt).includes('> sol'), `the query must not change:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('the effort strip shows the human name while the payload carries the protocol id', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('m', { name: 'Zed', efforts: [
      { id: 'xhigh', name: 'Extra High' },
    ], defaultEffort: 'xhigh' })] }],
    default: { provider: 'p1', model: 'm' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm' } })
  assert.ok(effortStripLine(h.vt)?.includes('[Extra High]'), viewOf(h.vt))
  assert.ok(!effortStripLine(h.vt)?.includes('xhigh'), `the protocol id must not render:\n${viewOf(h.vt)}`)
  h.vt.sendInput(ENTER) // focus
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), `the effort zone must own the keys:\n${viewOf(h.vt)}`)
  assert.ok(effortStripLine(h.vt)?.includes('[Extra High]'), `draft:\n${viewOf(h.vt)}`)
  assert.deepEqual(h.applied, [], 'focusing must not write')
  h.vt.sendInput(ENTER) // commit
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'm', reasoningEffort: 'xhigh' }])
  h.app.stop()
})

test('provider default cycles to the first and last advertised effort', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('m', { name: 'Zed', efforts: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ] })] }],
    default: { provider: 'p1', model: 'm' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm' } })
  assert.equal(effortDraft(h.vt), '[Default]', viewOf(h.vt))
  h.vt.sendInput(ENTER) // focus
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[Default]', viewOf(h.vt))
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[Low]', `→ first effort:\n${viewOf(h.vt)}`)
  h.vt.sendInput(LEFT)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[Default]', `← provider default:\n${viewOf(h.vt)}`)
  h.vt.sendInput(LEFT)
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[High]', `← wraps to the last effort:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('Enter is inert on a zero-result list', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput('zzzz')
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT)
  h.vt.sendInput(LEFT)
  // No selected item exists; the synchronous Enter handler cannot start runOwned.
  assert.deepEqual(h.applied, [])
  assert.ok(viewOf(h.vt).includes('No matching models'), viewOf(h.vt))
  h.app.stop()
})

test('Enter is inert on a failure row', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('m', { name: 'Sol' })] }],
    failures: [{ id: 'gw', name: 'Custom Gateway', message: 'refused' }],
    default: { provider: 'p1', model: 'm' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm' } })
  h.vt.sendInput(DOWN)
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT)
  h.vt.sendInput(LEFT)
  // The highlighted failure row has no modelRows entry, so no async apply starts.
  assert.deepEqual(h.applied, [])
  assert.ok(viewOf(h.vt).includes('Custom Gateway'), viewOf(h.vt))
  h.app.stop()
})

test('a wrapped badge row is mouse-inert while the model row focuses the effort', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const lines = renderAt(h, 26)
  const modelRow = lines.findIndex(line => line.includes('GPT-5.6 Sol'))
  const badgeRow = lines.findIndex(line => line.includes('[current]') && !line.includes('GPT-5.6 Sol'))
  assert.ok(modelRow >= 0 && badgeRow >= 0, lines.join('\n'))
  assert.equal(h.picker.handleMouse(mouse('press', 3, badgeRow, 26, 24)), undefined,
    'a press on the inert wrapped badge row must be rejected')
  h.picker.render(26)
  h.picker.handleMouse(mouse('press', 3, modelRow, 26, 24))
  h.picker.handleMouse(mouse('click', 3, modelRow, 26, 24))
  assert.deepEqual(h.applied, [], 'a reasoning-model click focuses the effort, it does not commit')
  assert.ok(renderAt(h, 72).some(line => line.includes('←→ effort')), 'the click must focus the effort')
  h.vt.sendInput(ENTER)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'sol', reasoningEffort: 'high' }])
  h.app.stop()
})

test('a long catalog error is clipped to the panel width', async () => {
  const h = await openPicker({ loading: true })
  h.picker.setLoadError('WebSocket closed unexpectedly because the remote host went away and the retry budget was exhausted')
  await h.vt.waitForRender()
  const lines = renderAt(h, 30)
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 30, `over-wide line: ${JSON.stringify(line)} (${visibleWidth(line)})`)
  }
  assert.ok(lines.some(line => line.includes('Model catalog unavailable')), lines.join('\n'))
  h.app.stop()
})

test('a wide-to-narrow wrap transition fences the stale single-line hit map', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('sol', { name: 'GPT-5.6 Sol Long Name', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }),
      model('m2', { name: 'Second' }),
    ] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  const wideRow = linesOf(h.vt).findIndex(line => line.includes('Second'))
  assert.ok(wideRow >= 0, viewOf(h.vt))
  h.vt.resize(50, 24)
  // BEFORE the repaint: the stale single-line geometry must reject the click
  // (the row above now wraps onto two physical lines).
  h.vt.sendInput(`\x1b[<0;20;${wideRow + 1}M`)
  h.vt.sendInput(`\x1b[<0;20;${wideRow + 1}m`)
  assert.deepEqual(h.applied, [], `a stale wrap-transition click must be rejected:\n${viewOf(h.vt)}`)
  await h.vt.waitForRender()
  const narrowRow = linesOf(h.vt).findIndex(line => line.includes('Second'))
  assert.ok(narrowRow >= 0, viewOf(h.vt))
  h.vt.sendInput(`\x1b[<0;20;${narrowRow + 1}M`)
  h.vt.sendInput(`\x1b[<0;20;${narrowRow + 1}m`)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'm2' }], `a fresh click must apply:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('the badge is right-aligned against the row edge', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const wide = renderAt(h, 72)
    .find(line => line.includes('GPT-5.6 Sol'))!
  assert.equal(visibleWidth(wide), 72, `a single-line badge row must sit flush right:\n${wide}`)
  assert.ok(wide.trimEnd().endsWith(']'), `the badge must be the last thing on the row:\n${wide}`)
  const narrow = renderAt(h, 20)
    .find(line => line.includes('[current]') && !line.includes('GPT-5.6 Sol'))!
  assert.equal(visibleWidth(narrow), 20, `the wrapped badge line must sit flush right:\n${narrow}`)
  h.app.stop()
})

test('a multi-line effort choice projects onto one strip line and never truncates the model label', async () => {
  // The strip projects the multi-line effort name onto ONE physical line
  // (`A B C D`), and the model row is decided only by its chips — so the full
  // model label can never be truncated by an effort label's line breaks.
  const label = 'Model name 123456789' // exactly 20 cells
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('sol', { name: label, efforts: [
      { id: 'multi', name: 'A\nB\nC\nD' }, { id: 'medium', name: 'Medium' },
    ], defaultEffort: 'medium' })] }],
    default: { provider: 'p2', model: 'ghost' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol', reasoningEffort: 'medium' } })
  h.vt.sendInput('\r') // focus this model's effort
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b[C') // cycle Medium -> the multi-line choice
  await h.vt.waitForRender()
  const rows = h.picker.render(53).map(line => line.replace(/\x1b\[[0-9;]*m/g, ''))
  assert.ok(rows.some(line => line.includes('A B C D')),
    `the multi-line effort name must project onto ONE strip line:\n${rows.join('\n')}`)
  assert.ok(rows.some(line => line.includes(label)),
    `the complete model label must survive:\n${rows.join('\n')}`)
  for (const row of rows) {
    assert.ok(!/[\r\n]/.test(row), `a row break leaked: ${JSON.stringify(row)}`)
    assert.ok(visibleWidth(row) <= 53, `over-wide row: ${JSON.stringify(row)}`)
  }
  h.app.stop()
})

test('a narrow wrapped badge drops whole chips instead of slicing one', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  // `[current] [default]` (19 cells, two state chips a single space apart): below
  // 19 the pre-painted `[current]` chip must drop WHOLE — a char-wise left trim
  // would produce both a `…rent]` fragment and a broken SGR sequence.
  for (const width of [18, 16]) {
    const rows = h.picker.render(width)
    const raw = rows.find(line => line.includes('…') && !line.includes('GPT-5.6 Sol'))
    assert.ok(raw !== undefined, `width ${width}: the wrapped badge row must render:\n${rows.join('\n')}`)
    // The escape-aware trim only lands BETWEEN tokens: no broken SGR survives.
    assert.ok(!raw.replace(/\x1b\[[0-9;]*m/g, '').includes('\x1b'),
      `width ${width}: a broken escape survived:\n${JSON.stringify(raw)}`)
    const badge = stripAnsi(raw)
    assert.ok(!badge.includes('rent]'), `width ${width}: a partial state chip survived:\n${badge}`)
    // Every `]` closes a WHOLE chip: no `[`-less remnant may survive.
    const wholeChips = badge.match(/\[[^\]]*\]/g) ?? []
    assert.equal((badge.match(/\]/g) ?? []).length, wholeChips.length,
      `width ${width}: a chip survived in fragments:\n${badge}`)
    // The ellipsis may only prefix a WHOLE surviving chip.
    assert.match(badge, /…\[(?:current|default)\]/,
      `width ${width}: the ellipsis landed inside a chip:\n${badge}`)
    assert.ok(badge.includes('[default]'), `width ${width}: the surviving chip must be whole:\n${badge}`)
    for (const line of rows) {
      assert.ok(visibleWidth(line) <= width, `width ${width}: over-wide row ${JSON.stringify(line)}`)
    }
  }
  // A real narrow frame: the dropped `[current]` leaves a WHOLE `[default]`, and
  // the surviving chip keeps its own `textMuted` ink.
  h.vt.resize(22, 24)
  await h.vt.waitForRender()
  const chipRow = rowOf(h.vt, '…')
  const frame = linesOf(h.vt)
  assert.ok(frame[chipRow]!.includes('[default]'), `the frame must keep the whole [default] chip:\n${viewOf(h.vt)}`)
  assert.ok(!frame[chipRow]!.includes('rent]'), `the frame must not slice a chip:\n${viewOf(h.vt)}`)
  assert.equal(h.vt.getCellFgRgb(chipRow, cellIndexOf(h.vt, chipRow, '[default]')),
    hexToRgb(currentPalette.textMuted),
    `the surviving chip must keep its textMuted ink:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a lone state chip is dropped whole, never sliced', async () => {
  // A current model with NO effort: the whole badge is the single `[current]`
  // chip (the directory default points elsewhere, so no `[default]` chip).
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('sol', { name: 'Sol' })] }],
    default: { provider: 'p2', model: 'ghost' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol' } })
  for (const width of [8, 7]) {
    const rows = h.picker.render(width)
    const plain = rows.map(stripAnsi)
    assert.ok(plain.some(line => line.includes('Sol')), `width ${width}: the label must stay painted:\n${rows.join('\n')}`)
    // `[current]` (9) cannot fit: the LONE chip must be absent whole — no
    // `urrent]`/`rrent]` fragment and no `[`-less remnant anywhere.
    assert.ok(!plain.some(line => line.includes('[') || line.includes(']')),
      `width ${width}: the lone chip must be absent whole:\n${rows.join('\n')}`)
    // The wrapped badge slot stays reserved as a blank row padded to the grant
    // (the whole chip dropped, nothing sliced).
    const blank = rows.find(line => stripAnsi(line) === '' && visibleWidth(line) === width)
    assert.ok(blank !== undefined, `width ${width}: the blank wrapped badge row stays reserved:\n${rows.join('\n')}`)
    for (const line of rows) {
      assert.ok(visibleWidth(line) <= width, `width ${width}: over-wide row ${JSON.stringify(line)}`)
    }
  }
  h.app.stop()
})

test('a provider effort name containing ` · ` is never split into strip parts', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('sol', { name: 'Sol', efforts: [{ id: 'high', name: 'High · Adaptive' }], defaultEffort: 'high' }),
    ] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol' } })
  // The effort lives on the strip as ONE human label; its own ` · ` is never a
  // badge-part boundary (it used to be torn when the row carried the effort).
  const wide = h.picker.render(72).map(stripAnsi)
  assert.ok(effortLineOf(wide)?.includes('[High · Adaptive]'),
    `wide: the whole effort label must survive:\n${wide.join('\n')}`)
  assert.ok(!effortLineOf(wide)?.includes('…Adaptive'),
    `wide: the name separator must not be treated as a part boundary:\n${wide.join('\n')}`)
  for (const width of [40, 34, 30]) {
    const rows = h.picker.render(width).map(stripAnsi)
    assert.ok(effortLineOf(rows)?.includes('Effort: High · Adaptive'),
      `width ${width}: the compact strip must keep the whole label:\n${rows.join('\n')}`)
    for (const line of rows) {
      assert.ok(visibleWidth(line) <= width, `width ${width}: over-wide row ${JSON.stringify(line)}`)
    }
  }
  h.app.stop()
})

test('a provider effort name carrying CR/LF never breaks the single-row contract', async () => {
  // Two break forms in one frame: Sol's effort name carries `\n`, Luna's `\r\n`.
  // Both names come verbatim from the model directory and must be folded onto
  // ONE physical strip row.
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('sol', { name: 'Sol', efforts: [{ id: 'high', name: 'High\nAdaptive' }], defaultEffort: 'high' }),
      model('luna', { name: 'Luna', efforts: [{ id: 'low', name: 'Low\r\nAdaptive' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol' } })
  const assertStrip = (width: number, needle: string): void => {
    const rows = h.picker.render(width)
    for (const row of rows) {
      assert.equal(/[\r\n]/.test(row), false, `width ${width}: a row break leaked: ${JSON.stringify(row)}`)
      assert.ok(visibleWidth(row) <= width, `width ${width}: over-wide row ${JSON.stringify(row)}`)
    }
    assert.ok(effortLineOf(rows.map(stripAnsi))?.includes(needle),
      `width ${width}: the folded effort name must survive on one strip line:\n${rows.map(stripAnsi).join('\n')}`)
  }
  for (const width of [30, 26, 23]) assertStrip(width, 'High Adaptive')
  h.vt.sendInput(DOWN) // select Luna
  await h.vt.waitForRender()
  for (const width of [30, 26, 23]) assertStrip(width, 'Low Adaptive')
  h.app.stop()
})

test('a narrow-to-wide unwrap transition fences the stale two-line hit map', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('sol', { name: 'GPT-5.6 Sol Long Name Extra Wrapping', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }),
      model('m2', { name: 'Second' }),
    ] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'sol' }, fullscreen: true })
  // Narrow first: the long-named model (label + chips) wraps onto two lines.
  h.vt.resize(50, 24)
  await h.vt.waitForRender()
  assert.ok(linesOf(h.vt).some(line => line.includes('Second')), viewOf(h.vt))
  const narrowRow = linesOf(h.vt).findIndex(line => line.includes('Second'))
  // Back to wide: the row above loses its wrapped line, so the stale two-line
  // geometry must not resolve the click (the frame's last-painted map is still
  // the narrow one until the resize repaint lands).
  h.vt.resize(80, 24)
  h.vt.sendInput(`\x1b[<0;5;${narrowRow + 1}M`)
  h.vt.sendInput(`\x1b[<0;5;${narrowRow + 1}m`)
  assert.deepEqual(h.applied, [], `a stale unwrap-transition click must be rejected:\n${viewOf(h.vt)}`)
  await h.vt.waitForRender()
  // The widened row renders on one line again...
  const wide = renderAt(h, 72)
  const modelLine = wide.findIndex(line => line.includes('GPT-5.6 Sol Long Name Extra Wrapping'))
  assert.ok(modelLine >= 0, wide.join('\n'))
  assert.ok(wide[modelLine]!.includes('[current] [default]'), `single line restored:\n${wide.join('\n')}`)
  // ...and the FRESH geometry (not the stale two-line one) resolves the click.
  const second = wide.findIndex(line => line.includes('Second'))
  assert.ok(second >= 0, wide.join('\n'))
  h.picker.render(72)
  h.picker.handleMouse(mouse('press', 3, second, 72, 24))
  h.picker.handleMouse(mouse('click', 3, second, 72, 24))
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'm2' }], `a fresh wide click must apply:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('mixed wrapped/unwrapped rows keep a stable height as the cursor moves', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('a', { name: 'A Long Wrapping Model Name', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }),
      model('b', { name: 'Plain' }),
      model('c', { name: 'Another Long Wrapping Name', efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'a' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'a' } })
  const width = 34
  const before = renderAt(h, width)
  const heightBefore = before.length
  assert.ok(before.some(line => line.includes('Plain')), before.join('\n'))
  h.vt.sendInput(DOWN) // wrapped -> plain
  await h.vt.waitForRender()
  const mid = renderAt(h, width)
  assert.equal(mid.length, heightBefore, `selection move must not change the height:\n${mid.join('\n')}`)
  h.vt.sendInput(DOWN) // plain -> wrapped
  await h.vt.waitForRender()
  const after = renderAt(h, width)
  assert.equal(after.length, heightBefore, `selection move must not change the height:\n${after.join('\n')}`)
  assert.ok(after.some(line => line.startsWith('> ') && line.includes('Another Long')),
    `the selected identity must stay visible:\n${after.join('\n')}`)
  h.app.stop()
})

test('a wrapped badge under a tight row grant stays in budget and keeps the selected identity', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('a', { name: 'A Long Wrapping Model Name', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }),
      model('b', { name: 'Second Long Wrapping Name', efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'a' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'a' } })
  const width = 30
  const grant = 8
  h.picker.setMaxRows(grant)
  const lines = renderAt(h, width)
  assert.ok(lines.length <= grant, `render must respect the grant ${grant}:\n${lines.join('\n')}`)
  assert.ok(lines.some(line => line.startsWith('> ') && line.includes('A Long')),
    `the selected primary identity must survive:\n${lines.join('\n')}`)
  const badgeRow = lines.findIndex(line => line.includes('effort') && !line.startsWith('> '))
  if (badgeRow >= 0) {
    assert.equal(h.picker.handleMouse(mouse('press', 3, badgeRow, width, 24)), undefined,
      'a wrapped badge row must stay inert under the tight grant')
  }
  h.app.stop()
})

test('effort edit mode consumes ↑/↓ and printable keys (no model move, no query/effort change)', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  assert.ok(rowLine(h.vt, 'Plain') !== undefined, `Plain must be a neighbour model:\n${viewOf(h.vt)}`)
  h.vt.sendInput(ENTER) // focus the effort
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  assert.equal(effortDraft(h.vt), '[Medium]')
  const searchBefore = contentLinesOf(h.vt).find(line => line.trimStart().startsWith('>'))!
  h.vt.sendInput(DOWN) // would move Sol -> Plain in model mode
  h.vt.sendInput(UP)
  h.vt.sendInput('x')
  h.vt.sendInput('9')
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.equal(effortDraft(h.vt), '[Medium]', `the effort must not change:\n${view}`)
  assert.ok(!contentLinesOf(h.vt).some(line => line.startsWith('> ') && line.includes('Plain')),
    `↑/↓ must not move the selected model:\n${view}`)
  const searchAfter = contentLinesOf(h.vt).find(line => line.trimStart().startsWith('>'))!
  assert.equal(searchAfter, searchBefore, `printable keys must not edit the query:\n${view}`)
  assert.deepEqual(h.applied, [], 'no write')
  h.app.stop()
})

test('entering and leaving effort edit preserves the query and the selected model', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput('so') // a query that keeps Sol in the filtered list
  await h.vt.waitForRender()
  const searchBefore = contentLinesOf(h.vt).find(line => line.trimStart().startsWith('>'))!
  h.vt.sendInput(ENTER) // focus the effort
  h.vt.sendInput(RIGHT) // medium -> high
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  assert.equal(effortDraft(h.vt), '[High]', viewOf(h.vt))
  h.vt.sendInput('\x1b') // back to model mode
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.equal(effortDraft(h.vt), '[High]', `the effort must persist:\n${view}`)
  assert.ok(!view.includes('←→ effort'), `the effort focus must be released:\n${view}`)
  assert.ok(contentLinesOf(h.vt).some(line => line.startsWith('> ') && line.includes('Sol')),
    `the selected model must persist:\n${view}`)
  const searchAfter = contentLinesOf(h.vt).find(line => line.trimStart().startsWith('>'))!
  assert.equal(searchAfter, searchBefore, `the query (and cursor) must survive the round trip:\n${view}`)
  h.app.stop()
})

test('an ultra-narrow layout keeps the effort on its compact strip (inactive and active)', async () => {
  const h = await openPicker({ directory: LAYOUT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const inactive = renderAt(h, 26)
  assert.ok(effortLineOf(inactive)?.includes('Effort: High'),
    `the compact effort strip must survive:\n${inactive.join('\n')}`)
  h.vt.sendInput(ENTER) // focus the effort
  await h.vt.waitForRender()
  const active = renderAt(h, 26)
  assert.ok(effortLineOf(active)?.includes('Effort: High · ←→'),
    `the focused compact strip must show the keys:\n${active.join('\n')}`)
  h.app.stop()
})

// Active Effort-mode settlement: the refusal must release the focus, preserve
// the model/local effort/query, and allow re-entry (§22/§53).
for (const outcome of ['rejected', 'cancelled', 'unsupported'] as const) {
  test(`an active effort-mode ${outcome} returns to Model mode and preserves the selection`, async () => {
    const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, outcome })
    h.vt.sendInput('sol') // a query to prove preservation
    await h.vt.waitForRender()
    h.vt.sendInput(ENTER) // focus the effort
    h.vt.sendInput(RIGHT) // medium -> high
    await h.vt.waitForRender()
    assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
    assert.equal(effortDraft(h.vt), '[High]', viewOf(h.vt))
    h.vt.sendInput(ENTER) // commit -> refused
    await h.vt.waitForRender()
    const view = viewOf(h.vt)
    assert.deepEqual(h.applied, [{ provider: 'p1', model: 'sol', reasoningEffort: 'high' }])
    assert.equal(h.closeCount(), 0, `a ${outcome} commit must not dismiss the overlay`)
    assert.ok(!view.includes('Selecting'), `the selecting state must clear:\n${view}`)
    assert.equal(effortDraft(h.vt), '[High]', `must return to Model mode:\n${view}`)
    assert.ok(!view.includes('←→ effort'), `the effort focus must be released:\n${view}`)
    assert.ok(view.includes('> sol'), `the query must be preserved:\n${view}`)
    h.vt.sendInput(ENTER) // re-entry
    await h.vt.waitForRender()
    assert.ok(viewOf(h.vt).includes('←→ effort'), `re-entry must work:\n${viewOf(h.vt)}`)
    h.app.stop()
  })
}

test('a delayed effort-mode refusal repaints back to Model mode after Selecting…', async () => {
  let resolveOutcome!: (value: ModelApplyOutcome) => void
  const deferredOutcome = new Promise<ModelApplyOutcome>((resolve) => { resolveOutcome = resolve })
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'sol' },
    apply: () => deferredOutcome,
  })
  h.vt.sendInput(ENTER) // focus
  h.vt.sendInput(RIGHT) // medium -> high
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER) // commit -> pending
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Selecting'), `Selecting must be painted first:\n${viewOf(h.vt)}`)
  resolveOutcome('rejected')
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(!view.includes('Selecting'), `the refusal must clear Selecting…:\n${view}`)
  assert.equal(effortDraft(h.vt), '[High]', `must return to Model mode:\n${view}`)
  assert.ok(!view.includes('←→ effort'), `the effort focus must be released:\n${view}`)
  assert.equal(h.closeCount(), 0)
  h.app.stop()
})

test('an active effort-mode indeterminate commit dismisses the overlay', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, outcome: 'indeterminate' })
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'sol', reasoningEffort: 'high' }])
  assert.equal(h.closeCount(), 1)
  h.app.stop()
})

test('an active effort-mode superseded commit retires its own panel', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, outcome: 'superseded' })
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER)
  // The resolved apply has no completion UI signal; this frame window lets its
  // runOwned result handler finish before checking the exact retirement.
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1)
  assert.ok(!viewOf(h.vt).includes('Selecting'), `a superseded op must not repaint:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a sessionless pending default save keeps ONE real Close exit (keyboard)', async () => {
  const pending = deferred<ModelApplyOutcome>()
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'plain' },
    sessionless: true,
    apply: () => pending.promise,
  })
  h.vt.sendInput(ENTER) // the explicit Save-default route
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'plain' }], 'one dispatch only')
  assert.ok(view.includes('Selecting'), `the pending save stays visible:\n${view}`)
  assert.ok(view.includes('Close [Esc]'), `the sessionless pending save offers the existing Close action:\n${view}`)
  // Every other pending selection/commit key stays inert.
  h.vt.sendInput(ENTER)
  h.vt.sendInput('\t')
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'plain' }], 'no second commit from the pending frame')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'one Esc closes the pending presentation')
  // Closing is presentation dismissal, never a cancellation/retry.
  pending.resolve('rejected')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'a late settlement never reopens or closes anything')
  h.app.stop()
})

test('a live pending model apply keeps its frozen no-commit/no-cancel bar', async () => {
  const pending = deferred<ModelApplyOutcome>()
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'plain' },
    apply: () => pending.promise,
  })
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Selecting'), viewOf(h.vt))
  assert.doesNotMatch(viewOf(h.vt), /Select \[Enter\]|Close \[Esc\]/u,
    'a live Session apply offers no second commit or cancellation action')
  h.vt.sendInput('\x1b')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0, 'Esc is inert while the live write is in flight')
  pending.resolve('rejected')
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0, 'a rejected live write keeps the picker usable')
  h.app.stop()
})

test('an active effort-mode thrown write returns to Model mode', async () => {
  let rejectOutcome!: (error: unknown) => void
  const deferredOutcome = new Promise<ModelApplyOutcome>((_resolve, reject) => { rejectOutcome = reject })
  const h = await openPicker({
    directory: EFFORT_DIRECTORY,
    current: { provider: 'p1', model: 'sol' },
    apply: () => deferredOutcome,
  })
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT)
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Selecting'), viewOf(h.vt))
  rejectOutcome(new Error('transport exploded'))
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(!view.includes('Selecting'), `the error must clear Selecting…:\n${view}`)
  assert.equal(effortDraft(h.vt), '[High]', `must return to Model mode:\n${view}`)
  assert.ok(!view.includes('←→ effort'), `the effort focus must be released:\n${view}`)
  assert.equal(h.closeCount(), 0)
  h.app.stop()
})

test('a directory refresh preserves the picker-local effort for a surviving model', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus
  h.vt.sendInput(RIGHT) // medium -> high
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  assert.equal(effortDraft(h.vt), '[High]', viewOf(h.vt))
  h.hydrate(EFFORT_DIRECTORY, { provider: 'p1', model: 'sol' }) // refresh, same catalog
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.equal(effortDraft(h.vt), '[High]', `the local effort must survive the refresh:\n${view}`)
  assert.ok(view.includes('←→ effort'), `the effort focus must survive the refresh:\n${view}`)
  h.app.stop()
})

test('a refresh that drops the local effort re-anchors to the model default', async () => {
  const narrower = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('sol', { name: 'Sol', efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }], defaultEffort: 'medium' }),
    ] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER)
  h.vt.sendInput(RIGHT) // medium -> high
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  assert.equal(effortDraft(h.vt), '[High]', viewOf(h.vt))
  h.hydrate(narrower, { provider: 'p1', model: 'sol' }) // 'high' is no longer advertised
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.equal(effortDraft(h.vt), '[Medium]', `must re-anchor to the model default:\n${view}`)
  assert.ok(!view.includes('High'), `the dropped effort must not linger:\n${view}`)
  h.app.stop()
})

test('a refresh that removes the bound model exits Effort mode without retargeting a neighbour', async () => {
  const other = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('plain', { name: 'Plain' }),
      model('other', { name: 'Other', efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'plain' },
  })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus Sol
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  h.hydrate(other, { provider: 'p1', model: 'plain' }) // Sol disappears
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(!view.includes('←→ effort'), `the effort focus must be released when its model vanishes:\n${view}`)
  assert.ok(view.includes('Other'), view)
  assert.ok(effortStripLine(h.vt)?.includes('No reasoning effort'), `a neighbour must stay INACTIVE (never retargeted):\n${view}`)
  h.app.stop()
})

test('a refresh that removes the bound model consumes the next key (no retarget)', async () => {
  const other = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('plain', { name: 'Plain' }),
      model('other', { name: 'Other', efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'plain' },
  })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus Sol
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  // The refresh removes Sol and selects the reasoning replacement.
  h.hydrate(other, { provider: 'p1', model: 'other' })
  await h.vt.waitForRender()
  assert.ok(!viewOf(h.vt).includes('←→ effort'), `the refresh must release the effort focus:\n${viewOf(h.vt)}`)
  // The key that would otherwise retarget the replacement is CONSUMED.
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.ok(!viewOf(h.vt).includes('←→ effort'), `the triggering key must not re-focus the replacement:\n${viewOf(h.vt)}`)
  assert.deepEqual(h.applied, [], 'the consumed key must not write')
  // The following key behaves normally again (focuses the reasoning row).
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), `the next key must behave normally:\n${viewOf(h.vt)}`)
  assert.deepEqual(h.applied, [], 'focusing must not write')
  h.app.stop()
})

test('a refresh that drops the reasoning metadata exits Effort mode to the no-effort fast path', async () => {
  const noReasoning = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('sol', { name: 'Sol' })] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus the effort
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  h.hydrate(noReasoning, { provider: 'p1', model: 'sol' }) // same model, no reasoning metadata
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(!view.includes('←→ effort'), `the focus must be released:\n${view}`)
  assert.ok(view.includes('Select [Enter]'), `the model-mode action must return:\n${view}`)
  h.vt.sendInput(ENTER) // the no-effort fast path commits directly
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'sol' }])
  h.app.stop()
})

test('removing then re-adding the bound model does not leave a stale swallow latch', async () => {
  const without = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('plain', { name: 'Plain' })] }],
    default: { provider: 'p1', model: 'plain' },
  })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus Sol
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  h.hydrate(without, { provider: 'p1', model: 'plain' }) // remove Sol -> latch set
  await h.vt.waitForRender()
  h.hydrate(EFFORT_DIRECTORY, { provider: 'p1', model: 'sol' }) // Sol returns BEFORE any input
  await h.vt.waitForRender()
  h.vt.sendInput(ENTER)
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'),
    `the re-hydration must clear the latch so Enter is not swallowed:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('a removal followed by a load error does not consume the next Esc', async () => {
  const without = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [model('plain', { name: 'Plain' })] }],
    default: { provider: 'p1', model: 'plain' },
  })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus Sol
  await h.vt.waitForRender()
  h.hydrate(without, { provider: 'p1', model: 'plain' }) // remove Sol -> latch set
  h.picker.setLoadError('connection refused') // must clear the latch
  await h.vt.waitForRender()
  h.vt.sendInput('\x1b') // Esc must close, not be consumed
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 1, 'the Esc after a load error must not be swallowed')
  h.app.stop()
})

test('a refresh that moves the configured selection keeps the Effort-bound row selected', async () => {
  const two = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('sol', { name: 'Sol', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' }),
      model('other', { name: 'Other', efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'sol' },
  })
  const h = await openPicker({ directory: two, current: { provider: 'p1', model: 'sol' } })
  h.vt.sendInput(ENTER) // focus Sol
  h.vt.sendInput(RIGHT) // low -> high
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('←→ effort'), viewOf(h.vt))
  assert.equal(effortDraft(h.vt), '[High]', viewOf(h.vt))
  h.hydrate(two, { provider: 'p1', model: 'other' }) // the configured selection moves
  await h.vt.waitForRender()
  const view = viewOf(h.vt)
  assert.ok(contentLinesOf(h.vt).some(line => line.startsWith('> ') && line.includes('Sol')),
    `the effort-bound row must stay selected:\n${view}`)
  assert.equal(effortDraft(h.vt), '[High]', `the active draft must sit on the selected row:\n${view}`)
  h.vt.sendInput(LEFT) // still acts on Sol
  await h.vt.waitForRender()
  assert.equal(effortDraft(h.vt), '[Low]', `← must still act on the bound row:\n${viewOf(h.vt)}`)
  h.vt.sendInput(ENTER)
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'sol', reasoningEffort: 'low' }])
  h.app.stop()
})

test('hostile catalog metadata never reaches the terminal raw', async () => {
  const hostile = 'evil\u001b]52;c;YXR0YWNr\u0007\u001b[2J\u009b2Jname'
  const h = await openPicker({ loading: true })
  h.hydrate(makeDirectory({
    groups: [{
      id: 'p1',
      name: hostile,
      models: [model('m1', { name: hostile, efforts: [{ id: 'low', name: hostile }], defaultEffort: 'low' })],
    }],
    failures: [{ id: 'p2', name: hostile, message: hostile }],
    default: { provider: 'p1', model: 'm1' },
  }))
  await h.vt.waitForRender()
  const raw = h.vt.writes.join('')
  assert.ok(!raw.includes('YXR0YWNr'), `no OSC 52 payload from catalog metadata reaches the terminal:\n${viewOf(h.vt)}`)
  assert.ok(!raw.includes('\u009b'), 'no raw C1 byte from catalog metadata reaches the terminal')
  assert.match(viewOf(h.vt), /evil/, 'the readable catalog metadata survives the projection')
  h.app.stop()
})

test('hostile catalog metadata is folded onto ONE physical row per picker field', async () => {
  // LF, CRLF, TAB and an OSC payload in provider/model/effort names: each is a
  // ONE-line picker field, so the boundary must fold it before the row budget
  // and the width measurement ever see it.
  const hostile = 'Evil\nName\r\nSecond\tRow\u001b]52;c;YXR0YWNr\u0007'
  const collapsed = 'Evil Name Second   Row'
  const h = await openPicker({ loading: true })
  h.hydrate(makeDirectory({
    groups: [{
      id: 'p1',
      name: hostile,
      models: [model('m1', { name: hostile, efforts: [{ id: 'low', name: hostile }], defaultEffort: 'low' })],
    }],
    failures: [{ id: 'p2', name: hostile, message: hostile }],
    default: { provider: 'p1', model: 'm1' },
  }))
  await h.vt.waitForRender()
  const rows = h.picker.render(72)
  for (const row of rows) {
    assert.ok(!row.includes('\n') && !row.includes('\r'),
      `a picker row carries an embedded line break: ${JSON.stringify(row)}`)
  }
  const view = viewOf(h.vt)
  assert.ok(view.includes(collapsed), `the collapsed catalog metadata survives:\n${view}`)
  const raw = h.vt.writes.join('')
  assert.ok(!raw.includes('YXR0YWNr'), `no OSC payload from catalog metadata reaches the terminal:\n${view}`)
  assert.ok(!raw.includes('\u009b'), 'no raw C1 byte from catalog metadata reaches the terminal')
  h.app.stop()
})

test('a hostile load error stays ONE safe physical row', async () => {
  const hostile = 'connection\nreset\r\nby\thost\u001b]52;c;YXR0YWNr\u0007'
  const h = await openPicker({ loading: true })
  h.picker.setLoadError(hostile)
  await h.vt.waitForRender()
  const rows = h.picker.render(72)
  for (const row of rows) {
    assert.ok(!row.includes('\n') && !row.includes('\r'),
      `the load-error row carries an embedded line break: ${JSON.stringify(row)}`)
  }
  const view = viewOf(h.vt)
  assert.match(view, /Model catalog unavailable: connection reset by   host/,
    `the collapsed load error is painted on one row:\n${view}`)
  const raw = h.vt.writes.join('')
  assert.ok(!raw.includes('YXR0YWNr'), `no OSC payload from the load error reaches the terminal:\n${view}`)
  assert.ok(!raw.includes('\u009b'), 'no raw C1 byte from the load error reaches the terminal')
  h.app.stop()
})

test('a hostile single-row model label keeps its painted click map', async () => {
  // The collapsed hostile label paints on ONE row; the picker's hit map is built
  // from those final rows, so clicking it must select/applying exactly that row.
  const hostile = 'Evil\nName\r\nSecond\tRow\u001b]52;c;YXR0YWNr\u0007'
  const directory = makeDirectory({
    groups: [{
      id: 'p1',
      name: 'P1',
      models: [model('m1', { name: hostile }), model('m2', { name: 'Plain' })],
    }],
    default: { provider: 'p1', model: 'm2' },
  })
  const h = await openPicker({ directory })
  const rendered = h.picker.render(72).map(stripAnsi)
  const row = rendered.findIndex(line => line.includes('Evil Name Second   Row'))
  assert.ok(row >= 0, `the collapsed hostile row is painted:\n${rendered.join('\n')}`)
  h.picker.handleMouse(mouse('press', 5, row, 72, 24))
  h.picker.handleMouse(mouse('click', 5, row, 72, 24))
  assert.deepEqual(h.applied, [{ provider: 'p1', model: 'm1' }],
    `the click map must address the collapsed row itself:\n${rendered.join('\n')}`)
  h.app.stop()
})

// ── Agent Team row, focus transitions, disable seat, token mouse, budgets ──

test('the Agent Team row shows the saved state and Tab moves focus models ⇄ team', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  const offRow = contentLinesOf(h.vt).find(line => line.includes('Agent Team'))!
  assert.ok(offRow.includes('On') && offRow.includes('[Off]'), `bracket marks the saved OFF state:\n${offRow}`)
  assert.ok(!offRow.startsWith('> '), 'the team row is not focused yet')
  assert.ok(viewOf(h.vt).includes('Tab Team'), `the models-zone hint advertises Tab Team:\n${viewOf(h.vt)}`)
  h.vt.sendInput('\t') // Tab -> team
  await h.vt.waitForRender()
  const focusedTeam = contentLinesOf(h.vt).find(line => line.includes('Agent Team'))!
  assert.ok(focusedTeam.startsWith('> Agent Team'), `the focused team row uses the > prefix:\n${focusedTeam}`)
  assert.ok(viewOf(h.vt).includes('Tab model'), `the team-zone hint:\n${viewOf(h.vt)}`)
  assert.ok(viewOf(h.vt).includes('Toggle [Enter]'), `the team-zone action:\n${viewOf(h.vt)}`)
  h.vt.sendInput('\t') // Tab -> models
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Tab Team'), `back to the models-zone hint:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('team Esc returns to models without closing the picker', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  assert.ok(contentLinesOf(h.vt).some(line => line.startsWith('> Agent Team')), viewOf(h.vt))
  h.vt.sendInput('\x1b') // Esc -> models, not close
  await h.vt.waitForRender()
  assert.equal(h.closeCount(), 0, 'team Esc must not close the picker')
  assert.ok(viewOf(h.vt).includes('Tab Team'), `Esc backs out to models:\n${viewOf(h.vt)}`)
  assert.ok(!contentLinesOf(h.vt).some(line => line.startsWith('> Agent Team')), 'team focus released')
  h.app.stop()
})

test('Enter on the team row performs one Host write and the saved bracket follows', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  h.vt.sendInput('\r') // toggle OFF -> ON
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 1, 'one admitted gesture')
  assert.deepEqual(team.setEnabledCalls, [true], 'one separate On write')
  assert.equal(team.attempts[0]?.runCalls, 1)
  const onRow = contentLinesOf(h.vt).find(line => line.includes('Agent Team'))!
  assert.ok(onRow.includes('[On]') && onRow.includes('Off'), `the saved bracket moves to On:\n${onRow}`)
  h.app.stop()
})

test('a refused Team gesture shows a notice and performs no write', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  team.nextRefusal = 'another operation is in progress'
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 1)
  assert.deepEqual(team.setEnabledCalls, [], 'a refused gesture writes nothing')
  const row = contentLinesOf(h.vt).find(line => line.includes('Agent Team'))!
  assert.ok(row.includes('On') && row.includes('[Off]'), `state tokens stay painted:\n${row}`)
  assert.ok(row.includes('another operation is in progress'), `the notice appends after the tokens:\n${row}`)
  h.app.stop()
})

test('an unknown Team write offers only a read-only R recheck', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const manual = team.queueManualRun()
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  h.vt.sendInput('\r') // toggle OFF -> ON; run() awaits the manual deferred
  await h.vt.waitForRender()
  assert.ok(contentLinesOf(h.vt).some(line => line.includes('Saving')), viewOf(h.vt))
  manual.resolve({ kind: 'indeterminate', reason: 'network lost' })
  await h.vt.waitForRender()
  const unknownRow = contentLinesOf(h.vt).find(line => line.includes('Agent Team'))!
  assert.ok(unknownRow.includes('Outcome unknown — R recheck'), `unknown row:\n${unknownRow}`)
  assert.ok(viewOf(h.vt).includes('Recheck [R]'), `the team-zone action is read-only:\n${viewOf(h.vt)}`)
  const writesBefore = team.setEnabledCalls.length
  // A fresh official read that the target did not land: R is READ-ONLY.
  team.setSnapshot({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  h.vt.sendInput('R')
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 1, 'R does not admit another gesture')
  assert.equal(team.setEnabledCalls.length, writesBefore, 'R performs no write')
  // A still-not-target readback cannot prove the dispatched write failed; the
  // row must stay `unknown` and offer no Retry.
  assert.ok(contentLinesOf(h.vt).some(line => line.includes('Outcome unknown')), `unknown must persist:\n${viewOf(h.vt)}`)
  assert.ok(!contentLinesOf(h.vt).some(line => line.includes('Save failed')), `unknown must not become failed:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('an OFF write over a recorded Session opens the disable seat; Esc cancels with zero writes', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: true, modelRequestHistory: 'recorded' })
  team.nextConfirmRequired = true
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  h.vt.sendInput('\r') // OFF target needs the independent seat
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 1)
  assert.deepEqual(team.setEnabledCalls, [], 'opening the seat performs no write')
  assert.ok(viewOf(h.vt).includes('Disable Agent Team'), `the seat must mount:\n${viewOf(h.vt)}`)
  h.vt.sendInput('\x1b') // Esc cancels the seat
  await h.vt.waitForRender()
  await h.vt.waitForRender()
  assert.deepEqual(team.setEnabledCalls, [], 'Cancel/Esc perform zero writes')
  assert.ok(!viewOf(h.vt).includes('Disable Agent Team'), `the seat closes:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('Confirm in the disable seat runs the OFF write once and closes on a proven readback', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: true, modelRequestHistory: 'recorded' })
  team.nextConfirmRequired = true
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.ok(viewOf(h.vt).includes('Disable Agent Team'))
  h.vt.sendInput('\x1b[C') // Right -> focus Confirm
  await h.vt.waitForRender()
  h.vt.sendInput('\r') // act
  await h.vt.waitForRender()
  await h.vt.waitForRender()
  assert.deepEqual(team.setEnabledCalls, [false], 'exactly one OFF write')
  assert.equal(team.attempts[0]?.runCalls, 1)
  assert.ok(!viewOf(h.vt).includes('Disable Agent Team'), `the seat closes after a proven readback:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('an 88x28 overlay shows more than eight model rows for a tall directory', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: Array.from({ length: 20 }, (_, i) => model(`m${i}`, { name: `Model ${String(i).padStart(2, '0')}` })) }],
    default: { provider: 'p1', model: 'm0' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'm0' }, columns: 88, rows: 28 })
  // The overlay must actually request the 88-wide step, not merely be mounted
  // on an 88-column terminal.
  const topBorder = linesOf(h.vt).find(line => line.includes('╭'))
  assert.ok(topBorder !== undefined, `the frame must paint a top border:
${viewOf(h.vt)}`)
  assert.equal(visibleWidth(topBorder!), 88, `the /model frame must be 88 wide, got ${visibleWidth(topBorder!)}:
${viewOf(h.vt)}`)
  const modelRows = contentLinesOf(h.vt).filter(line => /(?:^|\s)Model \d\d/u.test(line))
  assert.ok(modelRows.length > 8, `the 88x28 layout must show >8 model rows, got ${modelRows.length}:\n${viewOf(h.vt)}`)
  assert.ok(rowLine(h.vt, 'Agent Team') !== undefined, `the Team row stays inside:\n${viewOf(h.vt)}`)
  assert.ok(rowLine(h.vt, 'Tab Team') !== undefined, `the footer hint stays inside:\n${viewOf(h.vt)}`)
  h.app.stop()
})

test('the small-size matrix keeps the Team row and footer inside the frame', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: '供应商', models: [
      model('wide', { name: '模型名称非常长需要裁剪', efforts: [{ id: 'high', name: '非常高的推理强度' }, { id: 'low', name: 'Low' }], defaultEffort: 'high' }),
      model('plain', { name: 'Plain' }),
    ] }],
    default: { provider: 'p1', model: 'wide' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'wide' }, columns: 72, rows: 24 })
  for (const [columns, rows] of [[72, 24], [64, 20], [44, 20], [44, 10], [44, 8]] as const) {
    h.vt.resize(columns, rows)
    await h.vt.waitForRender()
    const lines = linesOf(h.vt)
    assert.ok(lines.some(line => line.includes('╭')) && lines.some(line => line.includes('╰')),
      `${columns}x${rows}: the overlay's top AND bottom border must stay inside the frame:\n${viewOf(h.vt)}`)
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= columns, `${columns}x${rows}: over-wide line ${JSON.stringify(line)} (${visibleWidth(line)})`)
      assert.equal((line.match(/\[/g) ?? []).length, (line.match(/\]/g) ?? []).length,
        `${columns}x${rows}: a half-cut chip: ${JSON.stringify(line)}`)
    }
    assert.ok(rowLine(h.vt, 'Agent Team') !== undefined, `${columns}x${rows}: the Team row must stay inside:\n${viewOf(h.vt)}`)
    assert.ok(rowLine(h.vt, 'Esc') !== undefined, `${columns}x${rows}: the footer hint must stay inside:\n${viewOf(h.vt)}`)
  }
  h.app.stop()
})

test('an effort candidate token press+click changes the draft only (never submits)', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const width = 72
  const lines = h.picker.render(width).map(stripAnsi)
  const row = lines.findIndex(line => line.includes('Reasoning Effort'))
  assert.ok(row >= 0, lines.join('\n'))
  const col = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf('Low')))
  assert.equal(h.picker.handleMouse(mouse('press', col, row, width, 24))?.handled, true, 'the press hits the Low token')
  assert.equal(h.picker.handleMouse(mouse('click', col, row, width, 24))?.handled, true, 'the click hits the Low token')
  assert.deepEqual(h.applied, [], 'an effort token never submits the model')
  const after = h.picker.render(width).map(stripAnsi)
  assert.ok(effortLineOf(after)?.includes('[Low]'), `the draft moved to Low:\n${after.join('\n')}`)
  assert.ok(after.some(line => line.includes('←→ effort')), 'the effort zone owns the keys after the click')
  h.app.stop()
})

test('an effort token press survives an ordinary focus repaint but not a resize', async () => {
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' } })
  const lines = h.picker.render(72).map(stripAnsi)
  const row = lines.findIndex(line => line.includes('Reasoning Effort'))
  const col = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf('Low')))
  h.picker.handleMouse(mouse('press', col, row, 72, 24))
  h.picker.render(72) // the press's own focus repaint must NOT drop the click
  h.picker.handleMouse(mouse('click', col, row, 72, 24))
  const after = h.picker.render(72).map(stripAnsi)
  assert.ok(effortLineOf(after)?.includes('[Low]'), `a normal press→repaint→release must act:\n${after.join('\n')}`)

  // A genuine WIDTH change invalidates the last-painted geometry: press at 72,
  // repaint at 60, then release at 60 must not act on a re-derived token.
  const wide = h.picker.render(72).map(stripAnsi)
  const wideRow = wide.findIndex(line => line.includes('Reasoning Effort'))
  const wideCol = visibleWidth(wide[wideRow]!.slice(0, wide[wideRow]!.indexOf('Medium')))
  h.picker.handleMouse(mouse('press', wideCol, wideRow, 72, 24))
  h.picker.render(60) // the resize repaint at a different width
  h.picker.handleMouse(mouse('click', wideCol, wideRow, 60, 24))
  const resizedAfter = h.picker.render(60).map(stripAnsi)
  assert.ok(resizedAfter.some(line => line.includes('Effort: Low')),
    `a resize between press and release must not change the draft:\n${resizedAfter.join('\n')}`)
  h.app.stop()
})

test('an effort token release after the selection moved never retargets another model', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('a', { name: 'Alpha', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' }),
      model('b', { name: 'Beta', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'a' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'a' } })
  const lines = h.picker.render(72).map(stripAnsi)
  const row = lines.findIndex(line => line.includes('Reasoning Effort'))
  const col = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf('High')))
  h.picker.handleMouse(mouse('press', col, row, 72, 24))
  h.vt.sendInput(DOWN) // the selection moves to Beta (same candidate names)
  await h.vt.waitForRender()
  h.picker.handleMouse(mouse('click', col, row, 72, 24))
  const after = h.picker.render(72).map(stripAnsi)
  assert.ok(effortLineOf(after)?.includes('[Low]'),
    `the stale press must never change Beta's draft:\n${after.join('\n')}`)
  h.app.stop()
})

test('an indeterminate Team write stays unknown on recheck and never re-sends', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  team.queueOutcome({ kind: 'indeterminate', reason: 'connection lost' })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  // Enter the Team zone and toggle On (a non-confirmed write).
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 1)
  assert.equal(team.setEnabledCalls.length, 1)
  assert.ok(viewOf(h.vt).includes('Outcome unknown'), viewOf(h.vt))
  // A second Enter is a READ-ONLY recheck: it must not dispatch another write.
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 1, 'recheck never begins a new gesture')
  assert.equal(team.setEnabledCalls.length, 1, 'recheck never re-sends')
  assert.ok(viewOf(h.vt).includes('Outcome unknown'), 'the old readback cannot downgrade unknown to failed')
  assert.ok(!viewOf(h.vt).includes('Save failed'), 'unknown must never become a Retryable failure')
  h.app.stop()
})

test('disposing the picker mid-write still releases the command-owned Team latch', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const manual = team.queueManualRun()
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  h.vt.sendInput('\r') // non-confirmed ON write starts and awaits the Host
  await h.vt.waitForRender()
  assert.equal(team.attempts.length, 1)
  const attempt = team.attempts[0]!
  assert.equal(attempt.abandonCalls, 0, 'the latch is held while the write is in flight')
  h.picker.dispose() // the UI goes away before the Host settles
  manual.resolve({ kind: 'committed' })
  await h.vt.waitForRender()
  assert.equal(attempt.abandonCalls, 1, 'settlement releases the latch even after UI disposal')
  h.app.stop()
})

test('disposing the picker before a rejected settlement also releases the latch', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const manual = team.queueManualRun()
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  h.vt.sendInput('\t')
  await h.vt.waitForRender()
  h.vt.sendInput('\r')
  await h.vt.waitForRender()
  const attempt = team.attempts[0]!
  h.picker.dispose()
  manual.resolve({ kind: 'rejected', reason: 'permission denied' })
  await h.vt.waitForRender()
  assert.equal(attempt.abandonCalls, 1, 'a rejected settlement after disposal still releases the latch')
  h.app.stop()
})

test('an effort press is rejected when the internal selection moved before the repaint', async () => {
  const directory = makeDirectory({
    groups: [{ id: 'p1', name: 'P1', models: [
      model('a', { name: 'Alpha', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' }),
      model('b', { name: 'Beta', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' }),
    ] }],
    default: { provider: 'p1', model: 'a' },
  })
  const h = await openPicker({ directory, current: { provider: 'p1', model: 'a' } })
  const lines = h.picker.render(72).map(stripAnsi) // paints A
  const row = lines.findIndex(line => line.includes('Reasoning Effort'))
  const col = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf('High')))
  h.picker.handleInput(DOWN) // internal selection -> B WITHOUT a repaint
  h.picker.handleMouse(mouse('press', col, row, 72, 24))
  h.picker.handleMouse(mouse('click', col, row, 72, 24))
  const after = h.picker.render(72).map(stripAnsi) // now paints B
  assert.ok(effortLineOf(after)?.includes('[Low]'),
    `a pre-repaint selection move must reject the press rather than retarget B:\n${after.join('\n')}`)
  h.app.stop()
})

test('a Team token press+click toggles via the admitted write', async () => {
  const team = new FakeTeam({ kind: 'ready', enabled: false, modelRequestHistory: 'none' })
  const h = await openPicker({ directory: EFFORT_DIRECTORY, current: { provider: 'p1', model: 'sol' }, team })
  const width = 72
  const lines = h.picker.render(width).map(stripAnsi)
  const row = lines.findIndex(line => line.includes('Agent Team'))
  assert.ok(row >= 0, lines.join('\n'))
  const col = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf('On')))
  assert.equal(h.picker.handleMouse(mouse('press', col, row, width, 24))?.handled, true, 'the press hits the On token')
  // A normal focus repaint between press and release must still commit.
  h.picker.render(width)
  assert.equal(h.picker.handleMouse(mouse('click', col, row, width, 24))?.handled, true, 'the click hits the On token')
  await h.vt.waitForRender()
  assert.equal(team.beginCalls, 1)
  assert.deepEqual(team.setEnabledCalls, [true], 'the team click toggles ON')
  h.app.stop()
})

// ── D3-3: the exact rc.2 deepseek-flash catalog route ──────────────────────

import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { startS4D3Application } from '../support/application-fixture.ts'
import { skippedInstallationReason } from '../support/optional-bundle-fixture.ts'

class FlashAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }
  override async *stream(): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ready' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ready' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('the real rc.2 DeepSeek catalog exposes deepseek-flash to the mounted /model picker and commits it', { skip: skippedInstallationReason([]) }, async t => {
  const adapter = new FlashAdapter()
  const app = await startS4D3Application(t, {
    bundles: [],
    presets: true,
    columns: 120,
    rows: 36,
    patches: [{ id: 'agent-default-model', config: { provider: 'scripted', model: 'review-model' } }] as never,
    prepareHost: async host => {
      host.ctx.llm.registerAdapter(['scripted'], adapter)
      await (host.ctx.get('credentials') as { set(ref: unknown, secret: string): Promise<unknown> })
        .set(credentialRef('DEEPSEEK_API_KEY'), 'd3-test-key')
    },
  })
  // The REAL published catalog: exact id + display name through the official
  // Host adapter (never a TUI-injected row), with no network call.
  const llm = app.host.ctx.llm as unknown as {
    listModels(provider: string): Promise<readonly { id: string; name?: string }[]>
    resolveModelInfo(provider: string, model: string): Promise<{ name?: string }>
  }
  const models = await llm.listModels('deepseek-official')
  const flash = models.find(model => model.id === 'deepseek-flash')
  assert.ok(flash !== undefined, `the official catalog carries deepseek-flash: ${JSON.stringify(models)}`)
  assert.equal(flash!.name, 'DeepSeek-V4.1-Flash')
  assert.equal((await llm.resolveModelInfo('deepseek-official', 'deepseek-flash')).name, 'DeepSeek-V4.1-Flash')
  assert.notEqual(models.find(model => model.name === 'DeepSeek-V4.1-Flash')?.id, 'DeepSeek-V4.1-Flash',
    'the display name is never used as the model ID')

  const agent = await app.submitFirstPrompt('Start the model route check')
  await agent.whenIdle()
  const modelSelections = () => (agent.session.snapshotEvents() as readonly { readonly type?: string }[])
    .filter(event => event.type === 'model/selection').length
  const initialSelectionCount = modelSelections()
  // `/model` through the production command path, then search the exact id.
  for (const character of '/model') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('/model'), 'the /model command input')
  app.vt.sendInput('\r')
  await app.waitFor(() => app.view().includes('Models') || app.view().includes('❯ /model'), 'the /model command result')
  if (app.view().includes('❯ /model')) {
    app.vt.sendInput('\r')
    await app.waitFor(() => app.view().includes('Models'), 'the mounted model picker')
  }
  for (const character of 'deepseek-flash') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('DeepSeek-V4.1-Flash'), 'the official picker row')
  app.vt.sendInput('\r') // select the highlighted exact identity
  await app.waitFor(() => modelSelections() > initialSelectionCount || /effort \[/iu.test(app.view()),
    'model selection or inline effort focus')
  if (/effort \[/iu.test(app.view())) {
    // A model with declared reasoning efforts opens the SAME panel's effort
    // choice; accept its default with the next Enter (the real apply path).
    app.vt.sendInput('\r')
  }
  await app.waitFor(() => modelSelections() > initialSelectionCount, 'the durable model/selection event')
  const durable = agent.session.snapshotEvents() as readonly { readonly type?: string; readonly data?: unknown }[]
  const selection = durable.filter(event => event.type === 'model/selection').at(-1)?.data as
    | { provider?: string; model?: string }
    | undefined
  assert.ok(selection !== undefined, 'the picker appends the durable model/selection intent')
  assert.deepEqual({ provider: selection.provider, model: selection.model }, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
  }, 'the exact provider+model identity is committed, never the display name')

  // Reopen: the committed selection carries the current marker.
  for (const character of '/model') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('/model'), 'the reopened /model command input')
  app.vt.sendInput('\r')
  await app.waitFor(() => app.view().includes('Models') || app.view().includes('❯ /model'), 'the reopened model command')
  if (app.view().includes('❯ /model')) app.vt.sendInput('\r')
  await app.waitFor(() => app.view().split('\n').some(line =>
    line.includes('DeepSeek-V4.1-Flash') && line.includes('current')),
  'the reopened current model row')
  const reopened = app.vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/gu, ''))
  const flashRow = reopened.findIndex(line => line.includes('DeepSeek-V4.1-Flash'))
  assert.ok(flashRow >= 0, `the reopened picker lists the model:\n${reopened.join('\n')}`)
  assert.match(reopened[flashRow]!, /current/u, 'the reopened picker marks the exact (provider,model) current')
})

test('without a readable official catalog deepseek-flash is absent, never fabricated', { skip: skippedInstallationReason([]) }, async t => {
  const app = await startS4D3Application(t, { bundles: [], columns: 120, rows: 36 })
  const llm = app.host.ctx.llm as unknown as { listModels(provider: string): Promise<readonly { id: string }[]> }
  assert.deepEqual(await llm.listModels('deepseek-official'), [], 'no credential and no discovery result')
  for (const character of '/model') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('/model'), 'the /model command input')
  app.vt.sendInput('\r')
  await app.waitFor(() => app.view().includes('Models') || app.view().includes('❯ /model'), 'the /model command result')
  if (app.view().includes('❯ /model')) {
    app.vt.sendInput('\r')
    await app.waitFor(() => app.view().includes('Models'), 'the mounted model picker')
  }
  await app.waitFor(() => app.view().includes('No models available'), 'the settled empty model catalog')
  const frame = app.vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/gu, ''))
  const top = frame.findIndex(line => line.includes('Models'))
  assert.ok(top >= 0, `the /model picker opened:\n${frame.join('\n')}`)
  const left = frame[top]!.indexOf('╭')
  const overlay = frame.slice(top).map(line => line.slice(left)).join('\n')
  assert.doesNotMatch(overlay, /deepseek-flash|DeepSeek-V4\.1-Flash/u,
    'the picker never fabricates a model row the Host did not offer')
})

test('a legal non-empty deployment catalog without deepseek-flash is authoritative', { skip: skippedInstallationReason([]) }, async t => {
  const adapter = new FlashAdapter()
  const app = await startS4D3Application(t, {
    bundles: [],
    presets: true,
    columns: 120,
    rows: 36,
    patches: [
      // A legal, NON-EMPTY deployment override of the official rc.2 catalog:
      // only the Pro model is offered. The picker must respect it.
      { id: 'llm-deepseek', config: { models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }] } },
      { id: 'agent-default-model', config: { provider: 'scripted', model: 'review-model' } },
    ] as never,
    prepareHost: async host => {
      host.ctx.llm.registerAdapter(['scripted'], adapter)
      await (host.ctx.get('credentials') as { set(ref: unknown, secret: string): Promise<unknown> })
        .set(credentialRef('DEEPSEEK_API_KEY'), 'd3-test-key')
    },
  })
  const llm = app.host.ctx.llm as unknown as { listModels(provider: string): Promise<readonly { id: string; name?: string }[]> }
  const models = await llm.listModels('deepseek-official')
  assert.deepEqual(models.map(model => model.id), ['deepseek-v4-pro'], 'the override is the effective official catalog')
  assert.equal(models.some(model => model.id === 'deepseek-flash'), false)

  const agent = await app.submitFirstPrompt('Start the override catalog check')
  await agent.whenIdle()
  for (const character of '/model') app.vt.sendInput(character)
  await app.waitFor(() => app.view().includes('/model'), 'the /model command input')
  app.vt.sendInput('\r')
  await app.waitFor(() => app.view().includes('Models') || app.view().includes('❯ /model'), 'the /model command result')
  if (app.view().includes('❯ /model')) {
    app.vt.sendInput('\r')
    await app.waitFor(() => app.view().includes('Models'), 'the mounted model picker')
  }
  for (const character of 'flash') app.vt.sendInput(character)
  await app.waitFor(() => /Models\s+0\/1/u.test(app.view()) && app.view().includes('No matching models'),
    'the override picker no-match frame')
  const frame = app.vt.getViewport().map(line => line.replace(/\x1b\[[0-9;]*m/gu, ''))
  assert.ok(frame.some(line => /Models\s+0\/1/u.test(line)), `the override catalog is the picker's only source:\n${frame.join('\n')}`)
  assert.ok(frame.some(line => /No matching models/u.test(line)), 'searching flash has no hit in the override')
  assert.ok(!frame.some(line => line.includes('DeepSeek-V4.1-Flash')), 'the omitted Flash display name is never painted')
  const selectionCountBeforeInertEnter = (agent.session.snapshotEvents() as readonly { readonly type?: string }[])
    .filter(event => event.type === 'model/selection').length
  app.vt.sendInput('\r') // inert: there is no Flash row to submit
  const durable = agent.session.snapshotEvents() as readonly { readonly type?: string; readonly data?: unknown }[]
  assert.equal(durable.filter(event => event.type === 'model/selection').length, selectionCountBeforeInertEnter,
    'the zero-result key handler has no selection producer')
  const selection = durable.filter(event => event.type === 'model/selection').at(-1)?.data as
    | { provider?: string; model?: string }
    | undefined
  const header = agent.session.requestHeader() as { config?: { provider?: string; model?: string } } | undefined
  assert.deepEqual({
    provider: selection?.provider ?? header?.config?.provider,
    model: selection?.model ?? header?.config?.model,
  }, { provider: 'scripted', model: 'review-model' }, 'no Flash identity can be submitted from the overridden catalog')
})
