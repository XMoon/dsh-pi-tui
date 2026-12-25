/**
 * The `/settings → Input & Terminal → Companion pane…` Detail tenant:
 * keyboard and pure-pointer parity, the 44-column floor, transaction
 * fencing, probe live updates and the real Settings-root Detail tenant mount.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@xmoon76/pi-tui'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountEmbeddedPage, type EmbeddedPageMount } from '../support/embedded-page-harness.ts'
import {
  CompanionPaneConfiguratorPage,
  type CompanionPaneConfiguratorPageIntents,
  type CompanionPaneField,
} from '../../src/tui/panels/companion-pane-configurator.ts'
import {
  SettingsWorkspacePanel,
  SETTINGS_SPECIALIST_ROUTE_ROW,
  type SettingsWorkspacePanelIntents,
  type SettingsWorkspaceRow,
  type SettingsWorkspaceSnapshot,
} from '../../src/tui/panels/settings-workspace-panel.ts'
import { createCompanionPanelCatalog, type CompanionPaneSettingsPort } from '../../src/app/companion/panel-registry.ts'
import type { CompanionProbeSnapshot } from '../../src/app/companion/pane-controller.ts'
import type { TuiSettingsDoc } from '../../src/runtime/config-port.ts'
import type { SettingsWorkspaceCommitOutcome } from '../../src/tui/panels/settings-workspace-panel.ts'
import { currentPalette } from '../../src/tui/theme/runtime.ts'

const BASE_DOC: TuiSettingsDoc = {
  theme: 'auto',
  iconStyle: 'emoji',
  footer: 'full',
  fullscreen: 'on',
  busyEnter: 'queue',
  localShellSandbox: 'bypass',
  homeEndKeys: 'input',
  displayPreset: 'compact',
  progressUpdates: 'milestones',
  gitAttribution: 'off',
  responseStyle: 'default',
  notificationMode: 'unfocused',
  notificationMethod: 'auto',
  terminalProgress: '9;4+7501',
  wheelScrollLines: '1',
  companionOpenMode: 'auto',
  companionHost: 'auto',
  companionMinColumns: '120',
  companionSplitPercent: '45',
  companionDisabledPanels: '',
}

interface MountOptions {
  readonly columns?: number
  readonly rows?: number
  readonly doc?: Partial<TuiSettingsDoc>
  readonly available?: boolean
  readonly probe?: CompanionProbeSnapshot
  readonly holdCommit?: boolean
  readonly omitEmptyDisabledPanels?: boolean
}

interface PageHarness {
  readonly page: CompanionPaneConfiguratorPage
  readonly vt: VirtualTerminal
  readonly mount: EmbeddedPageMount
  readonly doc: () => TuiSettingsDoc
  readonly setDoc: (next: Partial<TuiSettingsDoc>) => void
  readonly setAvailable: (value: boolean) => void
  readonly setProbe: (probe: CompanionProbeSnapshot) => void
  readonly emitProbe: (probe: CompanionProbeSnapshot) => void
  readonly emitCatalog: () => void
  readonly commits: readonly { readonly field: CompanionPaneField; readonly value: string }[]
  readonly clearCommits: () => void
  readonly warmProbes: readonly (string | undefined)[]
  readonly authoritativeChanges: () => number
  readonly doneCalls: () => number
  readonly requestRenders: () => number
  readonly probeListenerCount: () => number
  readonly catalogListenerCount: () => number
  readonly setOutcome: (outcome: SettingsWorkspaceCommitOutcome | undefined) => void
  readonly releaseCommit: () => void
  readonly holdNextCommits: (value: boolean) => void
  readonly frame: () => string
  readonly lines: () => readonly string[]
  readonly bar: () => string
  readonly rowOf: (needle: string, from?: number) => number
  readonly cellOf: (needle: string) => { readonly row: number; readonly col: number }
  readonly cellInRow: (rowNeedle: string, cellText: string) => { readonly row: number; readonly col: number }
  readonly key: (data: string) => Promise<void>
  readonly type: (text: string) => Promise<void>
  readonly click: (needle: string) => Promise<void>
  readonly clickCell: (cell: { readonly row: number; readonly col: number }) => Promise<void>
  readonly paint: () => Promise<void>
  readonly flush: () => Promise<void>
  readonly close: () => void
}

function cellColumn(line: string, index: number): number {
  return visibleWidth(line.slice(0, index))
}

async function mountPage(options: MountOptions = {}): Promise<PageHarness> {
  const vt = new VirtualTerminal(options.columns ?? 120, options.rows ?? 32)
  let doc: TuiSettingsDoc = { ...BASE_DOC, ...options.doc }
  const state = {
    available: options.available ?? true,
    probe: options.probe ?? { hostSetting: 'auto', state: 'idle' } as CompanionProbeSnapshot,
    nextOutcome: undefined as SettingsWorkspaceCommitOutcome | undefined,
    holdCommits: options.holdCommit === true,
  }
  const commits: { readonly field: CompanionPaneField; readonly value: string }[] = []
  const warmProbes: Array<string | undefined> = []
  const probeListeners = new Set<() => void>()
  const catalogListeners = new Set<() => void>()
  const commitWaiters: Array<() => void> = []
  const tasks: Promise<void>[] = []
  let authoritativeChanges = 0
  let doneCalls = 0
  let requestRenders = 0
  let mountRef: EmbeddedPageMount | undefined
  const builtinCatalog = createCompanionPanelCatalog()
  const companion: CompanionPaneSettingsPort = {
    catalog: {
      list: () => builtinCatalog.list(),
      get: id => builtinCatalog.get(id),
      subscribe: (listener) => {
        catalogListeners.add(listener)
        return () => { catalogListeners.delete(listener) }
      },
    },
    isAvailable: () => state.available,
    probeStatus: () => state.probe,
    warmProbe: async (hostOverride) => {
      warmProbes.push(hostOverride)
      return undefined
    },
    subscribeProbeChange: (listener) => {
      probeListeners.add(listener)
      return () => { probeListeners.delete(listener) }
    },
  }
  const applyField = (field: CompanionPaneField, value: string): void => {
    const next = { ...doc }
    if (field === 'companion-open-mode') next.companionOpenMode = value
    else if (field === 'companion-host') next.companionHost = value
    else if (field === 'companion-min-columns') next.companionMinColumns = value
    else if (field === 'companion-split-percent') next.companionSplitPercent = value
    else next.companionDisabledPanels = value
    doc = next
  }
  const intents: CompanionPaneConfiguratorPageIntents = {
    companion,
    readDocument: () => {
      if (options.omitEmptyDisabledPanels === true && doc.companionDisabledPanels === '') {
        const copy = { ...doc }
        delete (copy as Partial<TuiSettingsDoc>).companionDisabledPanels
        return copy
      }
      return doc
    },
    commit: async (field, value) => {
      commits.push({ field, value })
      if (state.holdCommits) await new Promise<void>(resolve => { commitWaiters.push(resolve) })
      const outcome = state.nextOutcome ?? { outcome: 'verified' }
      state.nextOutcome = undefined
      if (outcome.outcome === 'verified' || outcome.outcome === 'unverified') applyField(field, value)
      return outcome
    },
    runOwned: (_label, task, onError) => {
      const promise = Promise.resolve().then(task).catch((error: unknown) => {
        onError?.(error)
      })
      tasks.push(promise)
    },
    requestRender: () => {
      requestRenders += 1
      mountRef?.requestRender()
    },
    done: () => { doneCalls += 1 },
    onAuthoritativeChange: () => { authoritativeChanges += 1 },
  }
  const page = new CompanionPaneConfiguratorPage(intents)
  mountRef = mountEmbeddedPage(vt, page)
  const paint = async (): Promise<void> => { await vt.waitForRender() }
  const flush = async (): Promise<void> => {
    await paint()
    if (tasks.length > 0) await Promise.all(tasks)
    await paint()
  }
  await flush()
  const lines = (): readonly string[] => vt.getViewport().map(stripTerminalSequences)
  const frame = (): string => lines().join('\n')
  const bar = (): string => lines().at(-1) ?? ''
  const rowOf = (needle: string, from = 0): number => {
    for (let index = from; index < lines().length; index += 1) {
      if (lines()[index]!.includes(needle)) return index
    }
    assert.fail(`row "${needle}" not painted:\n${frame()}`)
  }
  const cellOf = (needle: string): { readonly row: number; readonly col: number } => {
    for (let row = 0; row < lines().length; row += 1) {
      const line = lines()[row]!
      const at = line.indexOf(needle)
      if (at >= 0) return { row, col: cellColumn(line, at) }
    }
    assert.fail(`cell "${needle}" not painted:\n${frame()}`)
  }
  const cellInRow = (rowNeedle: string, cellText: string): { readonly row: number; readonly col: number } => {
    const row = rowOf(rowNeedle)
    const line = lines()[row]!
    const at = line.indexOf(cellText)
    assert.ok(at >= 0, `cell "${cellText}" not painted on row "${rowNeedle}":\n${frame()}`)
    return { row, col: cellColumn(line, at) }
  }
  const key = async (data: string): Promise<void> => {
    vt.sendInput(data)
    await flush()
  }
  const type = async (text: string): Promise<void> => {
    for (const char of text) await key(char)
  }
  const clickCell = async (cell: { readonly row: number; readonly col: number }): Promise<void> => {
    vt.sendInput(`\x1b[<0;${cell.col + 1};${cell.row + 1}M`)
    await paint()
    vt.sendInput(`\x1b[<0;${cell.col + 1};${cell.row + 1}m`)
    await flush()
  }
  const click = async (needle: string): Promise<void> => { await clickCell(cellOf(needle)) }
  return {
    page,
    vt,
    mount: mountRef,
    doc: () => doc,
    setDoc: (next) => { doc = { ...doc, ...next } },
    setAvailable: (value) => { state.available = value },
    setProbe: (probe) => { state.probe = probe },
    emitProbe: (probe) => {
      state.probe = probe
      for (const listener of [...probeListeners]) listener()
    },
    emitCatalog: () => { for (const listener of [...catalogListeners]) listener() },
    commits,
    clearCommits: () => { commits.length = 0 },
    warmProbes,
    authoritativeChanges: () => authoritativeChanges,
    doneCalls: () => doneCalls,
    requestRenders: () => requestRenders,
    probeListenerCount: () => probeListeners.size,
    catalogListenerCount: () => catalogListeners.size,
    setOutcome: (outcome) => { state.nextOutcome = outcome },
    releaseCommit: () => {
      state.holdCommits = false
      for (const resolve of commitWaiters.splice(0)) resolve()
    },
    holdNextCommits: (value) => { state.holdCommits = value },
    frame,
    lines,
    bar,
    rowOf,
    cellOf,
    cellInRow,
    key,
    type,
    click,
    clickCell,
    paint,
    flush,
    close: () => { mountRef?.close() },
  }
}

test('mounting triggers a probe only when available and idle, and renders the host fact', async () => {
  const idle = await mountPage({
    probe: { hostSetting: 'auto', state: 'idle' },
  })
  assert.deepEqual(idle.warmProbes, [undefined], 'idle mount starts one warm probe')
  assert.match(idle.frame(), /Pane Host\s+auto/u)
  idle.close()

  const probing = await mountPage({
    probe: { hostSetting: 'auto', state: 'probing' },
  })
  assert.deepEqual(probing.warmProbes, [], 'an already probing host is not probed again')
  assert.match(probing.frame(), /probing…/u)
  probing.close()

  const ready = await mountPage({
    probe: { hostSetting: 'tmux', state: 'ready', hostId: 'tmux' },
  })
  assert.deepEqual(ready.warmProbes, [])
  assert.match(ready.frame(), /auto · detected: tmux/u)
  ready.emitProbe({ hostSetting: 'tmux', state: 'unavailable' })
  await ready.paint()
  assert.match(ready.frame(), /auto · unavailable/u)
  assert.ok(!ready.frame().includes('‣'), 'inline probe facts never carry the standalone status marker')
  ready.close()

  const unavailable = await mountPage({ available: false, probe: { hostSetting: 'auto', state: 'unavailable' } })
  assert.deepEqual(unavailable.warmProbes, [], 'an unavailable port never probes on mount')
  assert.match(unavailable.frame(), /Companion pane is unavailable in this session; stored preferences remain editable\./u)
  unavailable.close()
})

test('fullscreen and unavailable notice banners leave persisted controls editable', async () => {
  const fullscreen = await mountPage({ doc: { companionOpenMode: 'fullscreen' } })
  assert.match(fullscreen.frame(), /Global Open Mode is fullscreen; per-panel toggles are inactive until switched to auto or split\./u)
  assert.match(fullscreen.frame(), /> Open Mode\s+fullscreen/u)
  await fullscreen.key('\x1b[C')
  assert.deepEqual(fullscreen.commits, [{ field: 'companion-open-mode', value: 'auto' }])
  fullscreen.close()

  const unavailable = await mountPage({ available: false, probe: { hostSetting: 'auto', state: 'unavailable' } })
  assert.match(unavailable.frame(), /Companion pane is unavailable in this session; stored preferences remain editable\./u)
  assert.match(unavailable.frame(), /\[x\] Terminals/u)
  await unavailable.click('[x] Terminals')
  assert.deepEqual(unavailable.commits, [{ field: 'companion-disabled-panels', value: 'terminal' }])
  unavailable.close()
})

test('the inline probe fact is an inert non-target at both full and compact widths', async () => {
  const wide = await mountPage({
    probe: { hostSetting: 'auto', state: 'ready', hostId: 'tmux' },
  })
  assert.match(wide.frame(), /Pane Host\s+auto · detected: tmux/u)
  await wide.clickCell(wide.cellOf('detected: tmux'))
  assert.deepEqual(wide.commits, [], 'clicking the read-only probe fact never writes the host')
  assert.equal(wide.doc().companionHost, 'auto')
  await wide.clickCell(wide.cellInRow('Pane Host', 'auto'))
  assert.deepEqual(wide.commits, [{ field: 'companion-host', value: 'tmux' }],
    'the Pane Host value itself remains the cycle target')
  wide.close()

  const compact = await mountPage({
    columns: 30,
    rows: 24,
    probe: { hostSetting: 'auto', state: 'ready', hostId: 'tmux' },
  })
  assert.match(compact.frame(), /auto · detected: tmux/u)
  await compact.clickCell(compact.cellOf('detected: tmux'))
  assert.deepEqual(compact.commits, [], 'the wrapped probe fact is still inert')
  await compact.clickCell(compact.cellInRow('auto ·', 'auto'))
  assert.deepEqual(compact.commits, [{ field: 'companion-host', value: 'tmux' }])
  compact.close()
})

test('keyboard cycles open mode and host and steps the numeric fields with clamps', async () => {
  const h = await mountPage()
  await h.key('\x1b[C')
  assert.equal(h.doc().companionOpenMode, 'split')
  await h.key('\x1b[C')
  assert.equal(h.doc().companionOpenMode, 'fullscreen')
  await h.key('\x1b[D')
  assert.equal(h.doc().companionOpenMode, 'split')
  await h.key('\r')
  assert.equal(h.doc().companionOpenMode, 'fullscreen')
  await h.key('\x1b[D')
  await h.key('\x1b[D')
  assert.equal(h.doc().companionOpenMode, 'auto')

  await h.key('\x1b[B') // Pane Host
  assert.match(h.frame(), /> Pane Host/u)
  await h.key('\x1b[C')
  assert.equal(h.doc().companionHost, 'tmux')
  await h.key('\x1b[C')
  assert.equal(h.doc().companionHost, 'zellij')
  await h.key('\x1b[D')
  assert.equal(h.doc().companionHost, 'tmux')
  await h.key('\r')
  assert.equal(h.doc().companionHost, 'zellij')
  h.clearCommits()

  await h.key('\x1b[B') // Min Columns
  await h.key('\x1b[C')
  assert.equal(h.doc().companionMinColumns, '130')
  await h.key('\x1b[D')
  assert.equal(h.doc().companionMinColumns, '120')
  h.setDoc({ companionMinColumns: '300' })
  await h.key('\x1b[C')
  assert.equal(h.doc().companionMinColumns, '300')
  assert.equal(h.commits.length, 2, 'stepping past the upper bound never writes')
  h.setDoc({ companionMinColumns: '80' })
  await h.key('\x1b[D')
  assert.equal(h.doc().companionMinColumns, '80')

  await h.key('\x1b[B') // Split Width %
  await h.key('\x1b[C')
  assert.equal(h.doc().companionSplitPercent, '50')
  await h.key('\x1b[D')
  assert.equal(h.doc().companionSplitPercent, '45')
  h.setDoc({ companionSplitPercent: '65' })
  await h.key('\x1b[C')
  assert.equal(h.doc().companionSplitPercent, '65')
  h.setDoc({ companionSplitPercent: '25' })
  await h.key('\x1b[D')
  assert.equal(h.doc().companionSplitPercent, '25')
  h.clearCommits()
  await h.key('\x1b[D')
  assert.deepEqual(h.commits, [])
  h.close()
})

test('Enter opens an inline numeric edit that validates, commits, cancels and owns all keys', async () => {
  const h = await mountPage()
  await h.key('\x1b[B')
  await h.key('\x1b[B') // Min Columns
  await h.key('\r')
  assert.match(h.frame(), /Min Columns\s+120_/u)
  assert.equal(h.page.requestParentLeave({ categoryId: 'input-terminal', rowId: 'companion-pane', focus: 'rows' }, () => {}), 'refuse')
  assert.equal(h.page.blocksParentNavigation(), true)
  assert.match(h.bar(), /^Cancel \[Esc\]\s*$/u, 'the bar switches to Esc cancel only')
  assert.deepEqual(h.page.paintedBarSpans(), [], 'Enable all / Disable all are not painted or admitted')
  assert.ok(h.page.paintedEscapeSpan() !== undefined)
  const before = h.commits.length
  const hostCell = h.cellInRow('Pane Host', 'auto')
  h.vt.sendInput(`\x1b[<0;${hostCell.col + 1};${hostCell.row + 1}M`)
  await h.paint()
  h.vt.sendInput(`\x1b[<0;${hostCell.col + 1};${hostCell.row + 1}m`)
  await h.paint()
  assert.equal(h.commits.length, before, 'pointer presses are fenced while the numeric editor owns the keys')
  await h.key('a')
  await h.key('n')
  assert.equal(h.commits.length, before, 'batch shortcuts are exclusive to the numeric editor')
  await h.key('\x7f')
  await h.type('999')
  await h.key('\r')
  assert.equal(h.commits.length, before, 'out-of-range input never dispatches a write')
  assert.match(h.frame(), /Enter a whole number from 80 to 300\./u)
  assert.match(h.bar(), /^Cancel \[Esc\]\s*$/u)
  await h.key('\x1b')
  assert.equal(h.commits.length, before)
  assert.match(h.bar(), /^Enable all · Disable all · Back \[Esc\]\s*$/u)
  assert.equal(h.page.blocksParentNavigation(), false)
  assert.equal(h.page.requestParentLeave({ categoryId: 'input-terminal', rowId: 'companion-pane', focus: 'rows' }, () => {}), 'allow')

  await h.key('\r')
  await h.key('\x7f')
  await h.key('\x7f')
  await h.key('\x7f')
  await h.type('150')
  await h.key('\r')
  assert.equal(h.commits.at(-1)?.field, 'companion-min-columns')
  assert.equal(h.commits.at(-1)?.value, '150')
  assert.equal(h.doc().companionMinColumns, '150')
  assert.match(h.frame(), /Min Columns\s+150/u)
  assert.match(h.frame(), /Saved/u)
  assert.equal(h.authoritativeChanges(), 1)
  assert.match(h.bar(), /^Enable all · Disable all · Back \[Esc\]\s*$/u)

  await h.key('\x1b[B') // Split Width %
  await h.key('\r')
  assert.match(h.frame(), /Split Width %\s+45_/u)
  for (let index = 0; index < 2; index += 1) await h.key('\x7f')
  await h.type('24')
  await h.key('\r')
  assert.match(h.frame(), /Enter a whole number from 25 to 65\./u)
  await h.key('\x1b')
  assert.match(h.bar(), /^Enable all · Disable all · Back \[Esc\]\s*$/u)
  await h.key('\r')
  for (let index = 0; index < 2; index += 1) await h.key('\x7f')
  await h.type('60')
  await h.key('\r')
  assert.equal(h.commits.at(-1)?.field, 'companion-split-percent')
  assert.equal(h.commits.at(-1)?.value, '60')
  assert.equal(h.doc().companionSplitPercent, '60')
  h.close()
})

test('an inline numeric edit highlights only the field it edits', async () => {
  const h = await mountPage()
  await h.key('\x1b[B')
  await h.key('\x1b[B') // Min Columns
  await h.key('\r')
  assert.match(h.frame(), /Min Columns\s+120_/u)
  const minValue = h.cellInRow('Min Columns', '120_')
  const splitValue = h.cellInRow('Split Width %', '45')
  const rgb = (hex: string): number => Number.parseInt(hex.slice(1), 16)
  assert.equal(h.vt.getCellFgRgb(minValue.row, minValue.col), rgb(currentPalette.primary),
    'the edited field is painted in the active primary ink')
  assert.equal(h.vt.getCellFgRgb(splitValue.row, splitValue.col), rgb(currentPalette.text),
    'the other numeric field keeps the ordinary text ink')
  assert.notEqual(h.vt.getCellFgRgb(splitValue.row, splitValue.col), rgb(currentPalette.primary))
  h.close()
})

test('pure-pointer controls and the action bar drive the same validated writes', async () => {
  const h = await mountPage()
  await h.click('Open Mode')
  assert.equal(h.doc().companionOpenMode, 'split')
  await h.click('Pane Host')
  assert.equal(h.doc().companionHost, 'tmux')
  await h.clickCell(h.cellInRow('Min Columns', '+'))
  assert.equal(h.doc().companionMinColumns, '130')
  await h.clickCell(h.cellInRow('Min Columns', '−'))
  assert.equal(h.doc().companionMinColumns, '120')
  await h.clickCell(h.cellInRow('Split Width %', '+'))
  assert.equal(h.doc().companionSplitPercent, '50')
  await h.clickCell(h.cellInRow('Split Width %', '−'))
  assert.equal(h.doc().companionSplitPercent, '45')

  await h.click('[x] Background Jobs')
  assert.equal(h.doc().companionDisabledPanels, 'job')
  assert.match(h.frame(), /\[ \] Background Jobs/u)
  await h.key('\r')
  assert.equal(h.doc().companionDisabledPanels, '')
  assert.match(h.frame(), /\[x\] Background Jobs/u)

  const spans = h.page.paintedBarSpans()
  assert.deepEqual(spans.map(span => span.id), ['enable-all', 'disable-all'])
  assert.ok(spans[0]!.startCol < spans[1]!.startCol)
  const escape = h.page.paintedEscapeSpan()
  assert.ok(escape !== undefined && spans[1]!.endCol < escape.startCol, 'Esc back is the last painted segment')
  h.page.activateBarSpan('disable-all')
  await h.flush()
  assert.equal(h.doc().companionDisabledPanels, 'job,side,subagent,terminal')
  h.page.activateBarSpan('enable-all')
  await h.flush()
  assert.equal(h.doc().companionDisabledPanels, '')

  await h.key('n')
  assert.equal(h.doc().companionDisabledPanels, 'job,side,subagent,terminal')
  await h.key('a')
  assert.equal(h.doc().companionDisabledPanels, '')

  h.setDoc({ companionDisabledPanels: 'ext:unloaded/panel,job' })
  h.mount.requestRender()
  await h.flush()
  assert.match(h.frame(), /Unavailable \(unloaded plugin\)/u)
  assert.match(h.frame(), /ext:unloaded\/panel/u)
  assert.match(h.frame(), /Remove stale override/u)
  await h.key('a')
  assert.equal(h.doc().companionDisabledPanels, 'ext:unloaded/panel', 'Enable all preserves stale overrides')
  await h.flush()
  await h.click('Remove stale override')
  assert.equal(h.doc().companionDisabledPanels, '', 'removing the stale override keeps other choices intact')
  h.close()
})

test('panel rows toggle with Enter and Space and stale overrides also remove by keyboard', async () => {
  const h = await mountPage({ doc: { companionDisabledPanels: 'ext:unloaded/panel' } })
  for (let index = 0; index < 4; index += 1) await h.key('\x1b[B')
  assert.match(h.frame(), /> \[x\] Terminals/u)
  await h.key('\r')
  assert.equal(h.doc().companionDisabledPanels, 'ext:unloaded/panel,terminal')
  await h.flush()
  assert.match(h.frame(), /> \[ \] Terminals/u)
  await h.key(' ')
  assert.equal(h.doc().companionDisabledPanels, 'ext:unloaded/panel')
  await h.flush()
  // Walk to the stale override row (last selectable row).
  for (let index = 0; index < 4; index += 1) await h.key('\x1b[B')
  assert.match(h.frame(), /> ext:unloaded\/panel/u)
  const commits = h.commits.length
  await h.key('\r')
  assert.equal(h.commits.length, commits + 1)
  assert.equal(h.commits.at(-1)?.field, 'companion-disabled-panels')
  assert.equal(h.commits.at(-1)?.value, '')
  h.close()
})

test('the 44-column hard floor keeps every line bounded and every stepper/checkbox target live', async () => {
  const h = await mountPage({ columns: 44, rows: 24 })
  for (const line of h.lines()) {
    assert.ok(visibleWidth(line) <= 44, `line overflows 44 columns: ${JSON.stringify(line)}`)
  }
  assert.match(h.frame(), /Min Columns\s+120  − \+/u)
  assert.match(h.frame(), /\[x\] Terminals/u)
  await h.clickCell(h.cellInRow('Min Columns', '+'))
  assert.equal(h.doc().companionMinColumns, '130')
  await h.click('[x] Terminals')
  assert.equal(h.doc().companionDisabledPanels, 'terminal')
  h.close()

  const vt = new VirtualTerminal(44, 24)
  const page = new CompanionPaneConfiguratorPage({
    companion: {
      catalog: createCompanionPanelCatalog(),
      isAvailable: () => true,
      probeStatus: () => ({ hostSetting: 'auto', state: 'ready', hostId: 'tmux' }),
      warmProbe: async () => undefined,
      subscribeProbeChange: () => () => {},
    },
    readDocument: () => ({
      ...BASE_DOC,
      companionDisabledPanels: 'ext:unloaded/panel',
    }),
    commit: async () => ({ outcome: 'verified' }),
    runOwned: () => {},
    requestRender: () => {},
    done: () => {},
    onAuthoritativeChange: () => {},
  })
  for (const width of [44, 43, 20, 5, 1, 0]) {
    page.setMaxRows(24)
    const painted = page.render(width)
    for (const line of painted) {
      assert.ok(visibleWidth(line) <= Math.max(0, width), `width ${width}: ${JSON.stringify(line)}`)
    }
  }
  page.dispose()
  vt.stop()
})

test('wheel scrolling moves the viewport without changing the selection', async () => {
  const h = await mountPage({ columns: 100, rows: 10 })
  const before = h.lines().join('\n')
  const line = h.lines()[0]!
  const event = (wheelDelta: number): TuiMouseEvent => ({
    type: 'wheel',
    button: 'none',
    x: 2,
    y: 2,
    screenX: 2,
    screenY: 2,
    width: h.vt.columns,
    height: h.vt.rows,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta,
  } as TuiMouseEvent)
  assert.equal(h.page.handleMouse(event(1))?.handled, true)
  await h.paint()
  assert.notEqual(h.lines().join('\n'), before, 'the wheel moved the body viewport')
  assert.ok(line.length > 0)
  assert.equal(h.page.handleMouse(event(-1))?.handled, true)
  await h.paint()
  assert.equal(h.lines().join('\n'), before)
  h.close()
})

test('a resize revokes a held gesture until the new frame repaints', async () => {
  const h = await mountPage({ columns: 100, rows: 24 })
  assert.equal(h.page.pointerFrameCurrent(), true)
  const cell = h.cellOf('Open Mode')
  h.vt.sendInput(`\x1b[<0;${cell.col + 1};${cell.row + 1}M`)
  await h.paint()
  h.page.setMaxRows(h.vt.rows - 1)
  assert.equal(h.page.grantAwaitingPaint(), true)
  assert.equal(h.page.pointerFrameCurrent(), false)
  h.vt.sendInput(`\x1b[<0;${cell.col + 1};${cell.row + 1}m`)
  await h.paint()
  assert.deepEqual(h.commits, [], 'the stale release after resize is refused until a fresh frame')
  h.mount.requestRender()
  await h.paint()
  assert.equal(h.page.pointerFrameCurrent(), true)
  await h.click('Open Mode')
  assert.equal(h.doc().companionOpenMode, 'split')
  h.close()
})

test('saving-in-flight refuses parent leave and fences keyboard and pointer writes', async () => {
  const h = await mountPage({ holdCommit: true })
  h.vt.sendInput('\x1b[C')
  await h.paint()
  assert.equal(h.commits.length, 1)
  assert.match(h.frame(), /Saving…/u)
  assert.equal(h.page.requestParentLeave({ categoryId: 'input-terminal', rowId: 'companion-pane', focus: 'rows' }, () => {}), 'refuse')
  assert.equal(h.page.blocksParentNavigation(), true)
  assert.equal(h.page.handleMouse({
    type: 'press', button: 'left', x: 4, y: h.rowOf('Pane Host'), screenX: 4, screenY: h.rowOf('Pane Host'),
    width: h.vt.columns, height: h.vt.rows, shift: false, alt: false, ctrl: false,
  } as TuiMouseEvent), undefined)
  h.vt.sendInput('\x1b[C')
  h.vt.sendInput('n')
  await h.paint()
  assert.equal(h.commits.length, 1, 'no second write starts while saving')
  h.releaseCommit()
  await h.flush()
  assert.match(h.frame(), /Saved/u)
  assert.equal(h.commits.length, 1)
  assert.equal(h.authoritativeChanges(), 1)
  assert.equal(h.page.requestParentLeave({ categoryId: 'input-terminal', rowId: 'companion-pane', focus: 'rows' }, () => {}), 'allow')
  assert.equal(h.page.blocksParentNavigation(), false)
  await h.key('\x1b[C')
  assert.equal(h.commits.length, 2, 'a new write is admitted after settlement')
  h.close()
})

test('commit outcomes paint distinct status lines and refresh the parent only for verified/unverified', async () => {
  const h = await mountPage()
  h.setOutcome({ outcome: 'unverified', reason: 'read-back unavailable' })
  await h.key('\x1b[C')
  assert.match(h.frame(), /Unverified: read-back unavailable/u)
  assert.equal(h.authoritativeChanges(), 1)
  h.setOutcome({ outcome: 'not-saved', reason: 'configuration is stale' })
  await h.key('\x1b[C')
  assert.match(h.frame(), /Not saved: configuration is stale/u)
  assert.equal(h.authoritativeChanges(), 1)
  h.setOutcome({ outcome: 'indeterminate', reason: 'outcome unknown' })
  await h.key('\x1b[C')
  assert.match(h.frame(), /Outcome unknown: outcome unknown/u)
  assert.equal(h.authoritativeChanges(), 1)
  h.setOutcome({ outcome: 'verified' })
  await h.key('\x1b[C')
  assert.match(h.frame(), /Saved/u)
  assert.equal(h.authoritativeChanges(), 2)
  h.close()
})

test('a verified companion-host commit warms the next host and live probe changes repaint', async () => {
  const h = await mountPage()
  assert.deepEqual(h.warmProbes, [undefined])
  await h.key('\x1b[B') // Pane Host
  await h.key('\x1b[C')
  assert.equal(h.doc().companionHost, 'tmux')
  await h.flush()
  assert.deepEqual(h.warmProbes, [undefined, 'tmux'], 'the verified host commits warms that exact host')
  h.emitProbe({ hostSetting: 'tmux', state: 'ready', hostId: 'tmux' })
  assert.equal(h.page.grantAwaitingPaint(), true)
  assert.equal(h.page.pointerFrameCurrent(), false)
  await h.paint()
  assert.match(h.frame(), /tmux · detected: tmux/u)
  assert.equal(h.page.pointerFrameCurrent(), true)

  h.setOutcome({ outcome: 'unverified', reason: 'not confirmed' })
  await h.key('\x1b[C')
  await h.flush()
  assert.deepEqual(h.warmProbes, [undefined, 'tmux'], 'an unverified host commit never warms a new host')

  const unavailable = await mountPage({ available: false, probe: { hostSetting: 'auto', state: 'unavailable' } })
  await unavailable.key('\x1b[B')
  await unavailable.key('\x1b[C')
  assert.equal(unavailable.doc().companionHost, 'tmux')
  assert.deepEqual(unavailable.warmProbes, [], 'the unavailable port never warms a probe')
  unavailable.close()
  h.close()
})

test('dispose unsubscribes live sources and late settlements stay silent', async () => {
  const h = await mountPage({ holdCommit: true })
  h.vt.sendInput('\x1b[C')
  await h.paint()
  assert.equal(h.probeListenerCount(), 1)
  assert.equal(h.catalogListenerCount(), 1)
  const rendersAfterDispose = h.requestRenders()
  h.close()
  assert.equal(h.probeListenerCount(), 0)
  assert.equal(h.catalogListenerCount(), 0)
  h.emitProbe({ hostSetting: 'auto', state: 'ready', hostId: 'tmux' })
  h.emitCatalog()
  assert.equal(h.requestRenders(), rendersAfterDispose)
  h.releaseCommit()
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
  assert.equal(h.authoritativeChanges(), 0)
  assert.equal(h.requestRenders(), rendersAfterDispose)
})

/** A minimal real SettingsWorkspacePanel root hosting the real page. */
function mountRootPage(options: MountOptions = {}): {
  readonly panel: SettingsWorkspacePanel
  readonly lines: () => readonly string[]
  readonly frame: () => string
  readonly cellOf: (needle: string) => { readonly row: number; readonly col: number }
  readonly cellInRow: (rowNeedle: string, cellText: string) => { readonly row: number; readonly col: number }
  readonly clickCell: (cell: { readonly row: number; readonly col: number }) => Promise<void>
  readonly click: (needle: string) => Promise<void>
  readonly key: (data: string) => Promise<void>
  readonly commits: readonly { readonly field: CompanionPaneField; readonly value: string }[]
  readonly doc: () => TuiSettingsDoc
  readonly closes: () => number
  readonly pageDisposed: () => boolean
  readonly pageInstances: () => readonly CompanionPaneConfiguratorPage[]
  readonly dispose: () => void
} {
  const columns = options.columns ?? 140
  const rows = options.rows ?? 36
  let doc: TuiSettingsDoc = { ...BASE_DOC, ...options.doc }
  const commits: { readonly field: CompanionPaneField; readonly value: string }[] = []
  let closes = 0
  let pageDisposed = false
  const pages: CompanionPaneConfiguratorPage[] = []
  const probeListeners = new Set<() => void>()
  let probe: CompanionProbeSnapshot = options.probe ?? { hostSetting: 'tmux', state: 'ready', hostId: 'tmux' }
  const companion: CompanionPaneSettingsPort = {
    catalog: createCompanionPanelCatalog(),
    isAvailable: () => options.available ?? true,
    probeStatus: () => probe,
    warmProbe: async () => undefined,
    subscribeProbeChange: (listener) => {
      probeListeners.add(listener)
      return () => { probeListeners.delete(listener) }
    },
  }
  const row: SettingsWorkspaceRow = {
    id: 'companion-pane',
    category: 'input-terminal',
    label: 'Companion pane…',
    summary: 'Split · 4/4 panels · tmux',
    scope: 'Client companion pane · TUI settings document',
    freshness: 'ready',
    description: 'Configure the companion pane.',
    specialist: 'companion-pane',
    specialistAvailable: true,
  }
  const snapshot: SettingsWorkspaceSnapshot = {
    configReadiness: 'ready',
    capturedAt: 0,
    rows: [row],
  }
  let panelRef: SettingsWorkspacePanel | undefined
  const intents: SettingsWorkspacePanelIntents = {
    aboutVersionFacts: { tui: '0.0.0-test', dsh: '0.0.0-test' },
    rows: () => rows,
    columns: () => columns,
    requestRender: () => {},
    notice: () => undefined,
    onClose: () => { closes += 1 },
    onCopy: () => {},
    createCompanionPanePage: (done, onAuthoritativeChange) => {
      const page = new CompanionPaneConfiguratorPage({
        companion,
        readDocument: () => doc,
        commit: async (field, value) => {
          commits.push({ field, value })
          doc = {
            ...doc,
            ...(field === 'companion-open-mode' ? { companionOpenMode: value }
              : field === 'companion-host' ? { companionHost: value }
                : field === 'companion-min-columns' ? { companionMinColumns: value }
                  : field === 'companion-split-percent' ? { companionSplitPercent: value }
                    : { companionDisabledPanels: value }),
          }
          return { outcome: 'verified' }
        },
        runOwned: (_label, task) => { void Promise.resolve().then(task) },
        requestRender: () => {},
        done,
        onAuthoritativeChange,
      })
      const originalDispose = page.dispose.bind(page)
      page.dispose = () => {
        pageDisposed = true
        originalDispose()
      }
      pages.push(page)
      return page
    },
  }
  panelRef = new SettingsWorkspacePanel({ readSnapshot: () => snapshot }, intents, {
    initialRowId: 'companion-pane',
  })
  const render = (): readonly string[] => panelRef!.render(columns).map(stripTerminalSequences)
  let cached: readonly string[] = render()
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve()
    cached = render()
  }
  const lines = (): readonly string[] => cached
  const frame = (): string => lines().join('\n')
  const cellOf = (needle: string): { readonly row: number; readonly col: number } => {
    for (let rowIndex = 0; rowIndex < lines().length; rowIndex += 1) {
      const line = lines()[rowIndex]!
      const at = line.indexOf(needle)
      if (at >= 0) return { row: rowIndex, col: cellColumn(line, at) }
    }
    assert.fail(`cell "${needle}" not painted:\n${frame()}`)
  }
  const cellInRow = (rowNeedle: string, cellText: string): { readonly row: number; readonly col: number } => {
    const rowIndex = lines().findIndex(line => line.includes(rowNeedle))
    assert.ok(rowIndex >= 0, `row "${rowNeedle}" not painted:\n${frame()}`)
    const line = lines()[rowIndex]!
    const at = line.indexOf(cellText)
    assert.ok(at >= 0, `cell "${cellText}" not painted on "${rowNeedle}":\n${frame()}`)
    return { row: rowIndex, col: cellColumn(line, at) }
  }
  const clickCell = async (cell: { readonly row: number; readonly col: number }): Promise<void> => {
    cached = render()
    panelRef!.onCellPress(cell.col, cell.row)
    cached = render()
    panelRef!.onCellClick(cell.col, cell.row)
    cached = render()
    await flush()
  }
  return {
    panel: panelRef,
    lines,
    frame,
    cellOf,
    cellInRow,
    clickCell,
    click: async (needle) => { await clickCell(cellOf(needle)) },
    key: async (data) => {
      panelRef!.handleInput(data)
      cached = render()
      await flush()
    },
    commits,
    doc: () => doc,
    closes: () => closes,
    pageDisposed: () => pageDisposed,
    pageInstances: () => pages,
    dispose: () => { panelRef!.dispose() },
  }
}

test('the real Settings root mounts Companion pane as a Detail tenant and Esc back returns to Rows', async () => {
  assert.equal(Object.hasOwn(SETTINGS_SPECIALIST_ROUTE_ROW, 'companion-pane'), false,
    'Companion pane has no slash-command deeplink route')
  const h = mountRootPage()
  assert.match(h.frame(), /Companion pane…/u)
  assert.match(h.frame(), /Open…/u, 'the specialist row paints the Open… affordance')
  await h.key('\r')
  assert.equal(h.pageInstances().length, 1)
  assert.match(h.frame(), /Settings · Input & Terminal · Companion pane/u)
  assert.match(h.frame(), /Global Companion Settings/u)
  await h.key('\x1b')
  assert.equal(h.pageDisposed(), true, 'Esc back disposes the tenant instance')
  assert.match(h.frame(), /Settings · Input & Terminal · Rows/u)
  assert.equal(h.closes(), 0, 'the page back never closes the Settings lease')
  h.dispose()
})

test('a pure-pointer journey opens, edits, batches and backs out through the real root', async () => {
  const h = mountRootPage({ columns: 140, rows: 36 })
  // Rail -> row -> Open… -> page, entirely by painted cells.
  await h.click('Companion pane…')
  await h.click('Open…')
  assert.equal(h.pageInstances().length, 1)
  assert.match(h.frame(), /Settings · Input & Terminal · Companion pane/u)

  await h.click('Open Mode')
  assert.equal(h.doc().companionOpenMode, 'split')
  await h.click('Min Columns')
  assert.match(h.frame(), /Min Columns\s+120_/u)
  assert.match(h.frame(), /Cancel \[Esc\]/u)
  await h.click('Cancel [Esc]')
  assert.match(h.frame(), /Enable all · Disable all · Back \[Esc\]/u)
  assert.equal(h.doc().companionMinColumns, '120')
  await h.clickCell(h.cellInRow('Min Columns', '+'))
  assert.equal(h.doc().companionMinColumns, '130')
  await h.click('Disable all')
  assert.equal(h.doc().companionDisabledPanels, 'job,side,subagent,terminal')
  await h.click('Enable all')
  assert.equal(h.doc().companionDisabledPanels, '')

  // The Esc back bar segment returns to Rows, and the parent Esc back ladder
  // continues without leaving the lease prematurely.
  await h.click('Back [Esc]')
  assert.match(h.frame(), /Settings · Input & Terminal · Rows/u)
  assert.equal(h.closes(), 0)
  await h.click('Back [Esc]')
  await h.click('Close [Esc]')
  assert.equal(h.closes(), 1)
  h.dispose()
})
