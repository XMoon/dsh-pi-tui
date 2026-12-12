/**
 * Split-process optional anchor: the REAL Settings/Exit UI drives the Profile
 * Host stop decision on one immutable packed candidate.
 *
 * Two ordinary Linux-only Surface journeys:
 * - a verified `daemon → direct` save followed by `/exit` `Leave` keeps the
 *   shared Host and its sibling Client alive; a second Client's verified save
 *   and `Stop` runs ONE real in-process admin stop after the terminal release,
 *   ends the exact Host terminal and makes the sibling fail closed;
 * - two stale-mirror Clients prove the pre-open and accept-time fresh reads
 *   refuse a Host stop when another Client reverted the Profile, with ZERO
 *   admin stops and the live Host identity unchanged.
 *
 * Evidence level: real installed packed Host/Client processes, the real
 * authenticated scope identity, the real native terminal surface, the real
 * production admin control plane and the real durable Host records. The tests
 * are Linux-only because the legacy selectors and the UI journeys they replace
 * were Linux opt-in.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

import {
  createSplitProcessScene,
  composerDraft,
  matchesKnownDraft,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
  type SplitProcessUiStoppedHostFacts,
} from '../../../support/split-process-fixture.ts'
import {
  assertClientHostMatchesPublished,
  assertPublishedHostMatchesKernel,
  exchangeCookie,
  publishedKernelIdentity,
  readAuthenticatedIdentity,
  readScopeFiles,
} from '../../../support/split-process-authentication.ts'
import { waitForFrame } from '../../../support/split-process-skills-ui.ts'

const FRESH_READ_REFUSAL = 'host stop declined: the fresh authoritative Backend read did not confirm the transition'
const RELEASE_BEFORE_STOP = 'remote transport released before the daemon host stop'
const STEP_TIMEOUT_MS = 30_000
const NAVIGATION_TIMEOUT_MS = 120_000
const EXIT_TIMEOUT_MS = 120_000

test.skipIf(process.platform !== 'linux')(
  'persists cold public onboarding choices and migrates through the actual exit coordinator',
  async () => {
    const scene = await createSplitProcessScene()
    try {
      const first = await scene.startPublicDaemon({ label: 'onboarding-default', surface: 'onboarding', cols: 120, rows: 40 })
      expect(first.backend).toBeNull()
      expect(first.client).not.toBeNull()
      expect(first.host).not.toBeNull()
      expect(first.surface?.marker).toBe('onboarding')
      const host = await first.kernelState()
      expect((await first.daemonStatus()).fields.unit).toBe('none')
      const runtime = await waitForFrame(first, f => f.includes('Choose your runtime') && selected(f, 'Later'), 'cold default')
      expect(runtime).toContain('Daemon (Recommended)')
      // Explicitly choose Direct, not an automatic fallback.
      await first.press('Up')
      await waitForFrame(first, f => selected(f, 'Direct') && f.includes('Save and exit [Enter]'), 'migration confirmation')
      await first.press('Enter')
      await waitForFrame(first, f => selected(f, 'Leave daemon Host running and exit'), 'default Leave decision')
      await first.press('Enter')
      const exited = await first.waitForExit(EXIT_TIMEOUT_MS)
      expect(exited.code).toBe(0)
      expect(exited.signal).toBeNull()
      expect(exited.text).toContain('Relaunch using the saved backend:')
      expect((await first.kernelState()).hostBirth).toBe(host.hostBirth)
      expect((await first.kernelState()).hostState).toBe('alive')
      await first.close()

      const direct = await scene.startPublicDaemon({ label: 'onboarding-direct-relaunch', cols: 120, rows: 40 })
      expect(direct.backend).toBeNull()
      expect(direct.client).toBeNull()
      expect(direct.host).toBeNull()
      expect(direct.surface?.marker).toBe('composer')
      expect(await direct.text()).not.toContain('Choose your runtime')
      const startup = () => (parseYaml(readFileSync(patch, 'utf8')) as Array<{ id: string; config?: Record<string, unknown> }>).find(row => row.id === 'tui-startup')?.config
      expect(startup()?.backend).toBe('direct')
      expect(startup()?.onboarding).toBe('complete')

      // The ordinary Backend write remains independent of onboarding and
      // changes only the next-launch backend.
      await direct.submit('/settings')
      await waitForFrame(direct, f => f.includes('Settings · Categories'), 'Direct Settings')
      await direct.press('Down')
      await waitForFrame(direct, f => selected(f, 'Host'), 'Host category')
      await direct.press('Enter')
      await waitForFrame(direct, f => selected(f, 'Backend'), 'Backend row')
      await direct.press('Enter')
      await waitForFrame(direct, f => f.includes('Choose value') && selected(f, 'Direct'), 'Backend choice')
      await direct.press('Down')
      await waitForFrame(direct, f => selected(f, 'Daemon') && f.includes('Enter confirm'), 'Daemon candidate')
      await direct.press('Enter')
      await waitForFrame(direct, f => f.includes('Daemon works without installing'), 'ordinary Setup')
      await direct.press('Escape')
      await waitForFrame(direct, f => f.includes('Saved') && !f.includes('Daemon works without installing'), 'ordinary verified save')
      expect(startup()?.backend).toBe('daemon')
      expect(startup()?.onboarding).toBe('complete')
      for (let i = 0; i < 4; i++) {
        const frame = await direct.text()
        if (!frame.includes('Settings ·')) break
        const level = frame.split('\n').find(line => line.includes('Settings ·'))
        await direct.press('Escape')
        await waitForFrame(direct, f => !f.includes('Settings ·') || !f.includes(level!), 'return from Settings')
      }
      await waitForFrame(direct, f => f.includes('❯') && !f.includes('Settings ·'), 'Direct composer')
      await direct.submit('/exit')
      expect((await direct.waitForExit(EXIT_TIMEOUT_MS)).code).toBe(0)
      await direct.close()
      // Reuse is not required across a Direct writer's separate Loader.
      // Stop the exact old Host through the captured public authority so the
      // next cold launch reads the actual persisted progress.
      await first.stopHost()
      const complete = await scene.startPublicDaemon({ label: 'onboarding-complete-relaunch', cols: 120, rows: 40 })
      expect(complete.surface?.marker).toBe('composer')
      expect(complete.surface?.typed).toBe(true)
      expect(complete.surface?.cleared).toBe(true)
      expect(await complete.text()).not.toMatch(/Choose your runtime|Daemon setup/u)
      expect(startup()?.onboarding).toBe('complete')
      await complete.submit('/exit')
      expect((await complete.waitForExit(EXIT_TIMEOUT_MS)).code).toBe(0)
      await complete.close()
      await complete.stopHost()
    } finally {
      await scene.dispose()
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'a confirmed Direct to Daemon migration resumes only unfinished service choice across cold launches',
  async () => {
    const scene = await createSplitProcessScene()
    try {
      // The public launcher selects its backend before the Host-side legacy
      // settings migration. Seed the actual persisted USER Profile layer of
      // an existing Direct user, without an env selector or progress marker.
      const patch = join(scene.installation.profileDir, 'cordis.patch.yml')
      const prior = readFileSync(patch, 'utf8')
      const document = prior.split('\n').filter(line => line.trim() !== '[]').join('\n').trimEnd()
      writeFileSync(patch, `${document}${document === '' ? '' : '\n'}- id: tui-startup\n  config:\n    backend: direct\n`, { mode: 0o600 })
      const direct = await scene.startPublicDaemon({ label: 'old-direct', surface: 'onboarding', cols: 120, rows: 40 })
      expect(direct.backend).toBeNull()
      expect(direct.client).toBeNull()
      expect(direct.host).toBeNull()
      await waitForFrame(direct, f => f.includes('Switch to Daemon') && selected(f, 'Later'), 'old Direct migration offer')
      await direct.press('Up')
      await waitForFrame(direct, f => selected(f, 'Keep Direct for now'), 'Keep Direct candidate')
      await direct.press('Up')
      await waitForFrame(direct, f => selected(f, 'Switch to Daemon (Recommended)') && f.includes('Save and exit [Enter]'), 'Daemon migration confirmation')
      await direct.press('Enter')
      const exited = await direct.waitForExit(EXIT_TIMEOUT_MS)
      expect(exited.code).toBe(0)
      expect(exited.signal).toBeNull()
      expect(exited.text).toContain('Relaunch using the saved backend:')
      await direct.close()
      const patch = join(scene.installation.profileDir, 'cordis.patch.yml')
      const startup = () => (parseYaml(readFileSync(patch, 'utf8')) as Array<{ id: string; config?: Record<string, unknown> }>).find(row => row.id === 'tui-startup')?.config
      expect(startup()?.backend).toBe('daemon')
      expect(startup()?.onboarding).toBe('backend-confirmed')
      const service = await scene.startPublicDaemon({ label: 'confirmed-daemon', surface: 'onboarding', cols: 120, rows: 40 })
      expect(service.backend).toBeNull()
      expect(service.client).not.toBeNull()
      expect(service.host).not.toBeNull()
      const initial = await waitForFrame(service, f => f.includes('Daemon setup') && f.includes('Keep current setup') && selected(f, 'Later'), 'resumed service choice')
      expect(initial).not.toContain('Choose your runtime')
      const host = await service.kernelState()
      const unit = (await service.daemonStatus()).fields.unit
      await service.press('Enter')
      await waitForFrame(service, f => !f.includes('Daemon setup') && f.includes('❯'), 'Later closes service Overlay')
      await service.type('later-probe')
      await waitForFrame(service, f => /❯\s*later-probe/u.test(f), 'actual restored composer')
      await service.press('Ctrl+U')
      await waitForFrame(service, f => !f.includes('later-probe'), 'composer cleared')
      expect(startup()?.onboarding).toBe('backend-confirmed')
      expect((await service.daemonStatus()).fields.unit).toBe(unit)
      await service.submit('/exit')
      expect((await service.waitForExit(EXIT_TIMEOUT_MS)).code).toBe(0)
      await service.close()

      const resumed = await scene.startPublicDaemon({ label: 'service-choice-resumed', surface: 'onboarding', cols: 120, rows: 40 })
      expect((await resumed.kernelState()).hostBirth).toBe(host.hostBirth)
      await waitForFrame(resumed, f => f.includes('Daemon setup') && selected(f, 'Later'), 'unfinished service returns')
      await resumed.press('Up')
      await waitForFrame(resumed, f => selected(f, 'Keep current setup') && f.includes('Confirm [Enter]'), 'Keep confirmation')
      await resumed.press('Enter')
      await waitForFrame(resumed, f => !f.includes('Daemon setup') && f.includes('❯'), 'service complete')
      expect(startup()?.onboarding).toBe('complete')
      expect((await resumed.daemonStatus()).fields.unit).toBe(unit)
      expect((await resumed.kernelState()).hostBirth).toBe(host.hostBirth)
      await resumed.submit('/exit')
      expect((await resumed.waitForExit(EXIT_TIMEOUT_MS)).code).toBe(0)
      await resumed.close()
      await resumed.stopHost()
      const complete = await scene.startPublicDaemon({ label: 'completed-service', cols: 120, rows: 40 })
      expect(complete.surface?.marker).toBe('composer')
      expect(complete.surface?.typed).toBe(true)
      expect(complete.surface?.cleared).toBe(true)
      expect(await complete.text()).not.toMatch(/Choose your runtime|Daemon setup/u)
      expect(startup()?.onboarding).toBe('complete')
      expect((await complete.daemonStatus()).fields.unit).toBe(unit)
      await complete.submit('/exit')
      expect((await complete.waitForExit(EXIT_TIMEOUT_MS)).code).toBe(0)
      await complete.close()
      await complete.stopHost()
    } finally {
      await scene.dispose()
    }
  },
)

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function selected(frame: string, label: string): boolean {
  // A selected row/candidate/option lives in its own column or overlay box:
  // its cursor is NOT necessarily the first non-space cell of the line.
  return new RegExp(`^.*> ${escapeRegExp(label)}(?:\\s|$)`, 'mu').test(frame)
}

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const cwd = join(scene.workDir, `${label}-workspace`)
  const home = join(scene.workDir, `${label}-home`)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

/**
 * Seed the Profile startup backend through the official legacy `settings.yaml`
 * import, before any Host exists. Only the `tui-startup` section is changed;
 * unrelated keys of an existing seed survive. The imported file is 0600.
 */
function seedStartupBackend(scene: SplitProcessScene, backend: 'direct' | 'daemon'): void {
  const path = join(scene.installation.dshHome, 'settings.yaml')
  let document: Record<string, any> = {}
  if (existsSync(path)) {
    const parsed = parseYaml(readFileSync(path, 'utf8'))
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('the Scene settings.yaml is not a plain object')
      }
      document = parsed as Record<string, any>
    }
  }
  const existing = document['tui-startup']
  if (existing !== undefined && (existing === null || typeof existing !== 'object' || Array.isArray(existing))) {
    throw new Error('the Scene settings.yaml carries a non-object tui-startup section')
  }
  document['tui-startup'] = { ...(existing as Record<string, unknown> | undefined), backend }
  writeFileSync(path, stringifyYaml(document), { mode: 0o600 })
  chmodSync(path, 0o600)
}

async function waitForText(
  client: SplitProcessClient,
  text: string,
  label: string,
  timeoutMs = NAVIGATION_TIMEOUT_MS,
): Promise<string> {
  return await waitForFrame(client, frame => frame.includes(text), label, timeoutMs)
}

async function waitForComposer(client: SplitProcessClient, label: string): Promise<string> {
  return await waitForFrame(
    client,
    frame => frame.includes('❯'),
    `${label}: composer seat`,
    60_000,
  )
}

function selectedRowMarker(frame: string): string | undefined {
  return frame.split('\n').find(line => line.includes('> '))
}

async function selectRow(
  client: SplitProcessClient,
  predicate: (frame: string) => boolean,
  label: string,
  limit = 24,
): Promise<string> {
  let frame = await client.text()
  if (predicate(frame)) return frame
  // The initial selection is not assumed: walk to the top, then down through
  // the live candidates. Only a REAL selected-row change authorizes the next
  // step; an unrelated repaint with the same selected row is not progress.
  for (const direction of ['Up', 'Down'] as const) {
    for (let step = 0; step < limit; step += 1) {
      const beforeMarker = selectedRowMarker(frame)
      await client.press(direction)
      let changed = false
      const deadline = Date.now() + 2_000
      for (;;) {
        frame = await client.text()
        if (predicate(frame)) return frame
        const marker = selectedRowMarker(frame)
        if (marker !== undefined && marker !== beforeMarker) {
          changed = true
          break
        }
        if (Date.now() >= deadline) break
        await sleep(50)
      }
      if (!changed) break
    }
  }
  const markers = frame.split('\n').filter(line => line.includes('> ')).slice(0, 40)
  const rows = frame.split('\n').filter(line => line.includes('Backend')).slice(0, 10)
  throw new Error(`${label}: target never selected; markers=${JSON.stringify(markers)}; backend=${JSON.stringify(rows)}; tail=${JSON.stringify(frame.slice(-2000))}`)
}

async function openSettings(client: SplitProcessClient, label: string): Promise<void> {
  await waitForComposer(client, label)
  await client.submit('/settings')
  await waitForText(client, 'Settings · Categories', `${label}: Settings root`)
}

async function openHostCategory(client: SplitProcessClient, label: string): Promise<void> {
  await selectRow(client, frame => selected(frame, 'Host'), `${label}: Host category`)
  await client.press('Enter')
  await waitForText(client, 'Settings · Host · Rows', `${label}: Host rows`)
}

async function openBackendDetail(
  client: SplitProcessClient,
  value: 'Direct' | 'Daemon',
  label: string,
): Promise<string> {
  await selectRow(client, frame => selected(frame, 'Backend'), `${label}: Backend row`)
  // The Rows level paints the selected row's Detail preview; Enter on the
  // editable row opens the CHOICE, so the preview must be read before it. The
  // lifetime sentence is painted truncated, so its stable prefix is the fact.
  return await waitForFrame(
    client,
    frame => new RegExp(`Value\\s+${value}(?:\\s|$)`, 'u').test(frame)
      && frame.includes('Applies on next launch; current TUI/Host remains'),
    `${label}: ${value} Backend detail`,
    30_000,
  )
}

function assertBackendDetail(frame: string, label: string): void {
  expect(/Enter choose|Change \[Enter\]/u.test(frame), `${label}: the explicit writable action`).toBe(true)
}

async function openBackendChoice(client: SplitProcessClient, label: string): Promise<string> {
  await client.press('Enter')
  return await waitForFrame(
    client,
    frame => frame.includes('Enter confirm') && frame.includes('Direct') && frame.includes('Daemon'),
    `${label}: backend candidates`,
  )
}

async function chooseBackendCandidate(
  client: SplitProcessClient,
  target: 'Direct' | 'Daemon',
  label: string,
): Promise<void> {
  const opened = await waitForFrame(
    client,
    frame => /Enter confirm/u.test(frame) && /Direct/u.test(frame) && /Daemon/u.test(frame),
    `${label}: backend candidates`,
    STEP_TIMEOUT_MS,
  )
  if (!selected(opened, target)) {
    // The choice opens on the CURRENT candidate and the two-candidate list
    // clamps: move only in the direction that reaches the target.
    if (selected(opened, 'Direct') && target === 'Daemon') {
      await client.press('Down')
    } else if (selected(opened, 'Daemon') && target === 'Direct') {
      await client.press('Up')
    } else {
      throw new Error(`${label}: no selected candidate can reach ${target}; tail=${JSON.stringify(opened.slice(-1500))}`)
    }
  }
  const focused = await waitForFrame(
    client,
    frame => selected(frame, target),
    `${label}: ${target} candidate focus`,
    10_000,
  )
  expect(focused.includes('Enter confirm'), `${label}: Enter confirm is not painted for the focused candidate`).toBe(true)
  await client.press('Enter')
  if (target === 'Daemon') await dismissDaemonSetupFollowUp(client, label)
  await waitForFrame(
    client,
    frame => new RegExp(`Value\\s+${target}(?:\\s|$)`, 'u').test(frame) && frame.includes('Saved'),
    `${label}: ${target} verified save`,
    60_000,
  )
}

/** Withdraw the verified transition suggestion without management IO. */
async function dismissDaemonSetupFollowUp(client: SplitProcessClient, label: string): Promise<void> {
  await waitForFrame(
    client,
    frame => frame.includes('Daemon setup') && frame.includes('Daemon works without installing'),
    `${label}: optional daemon setup`,
    60_000,
  )
  await client.press('Escape')
  await waitForFrame(
    client,
    frame => !frame.includes('Daemon works without installing') && /Value\s+Daemon(?:\s|$)/u.test(frame) && frame.includes('Saved'),
    `${label}: restored Backend detail`,
    15_000,
  )
}

function settingsLevel(frame: string): string | undefined {
  return frame.split('\n').find(line => line.includes('Settings ·'))
}

function settingsChoiceOpen(frame: string): boolean {
  return frame.includes('Enter confirm')
}

async function closeSettings(client: SplitProcessClient, label: string): Promise<void> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const frame = await client.text()
    if (!frame.includes('Settings ·')) break
    const level = settingsLevel(frame)
    if (level === undefined) {
      throw new Error(`${label}: Settings header is not paintable; tail=${JSON.stringify(frame.slice(-1500))}`)
    }
    if (Date.now() >= deadline) {
      throw new Error(`${label}: Settings did not close; tail=${JSON.stringify(frame.slice(-1500))}`)
    }
    const choiceOpen = settingsChoiceOpen(frame)
    await client.press('Escape')
    // The next Esc is authorized only by a REAL level/seat change: a shallower
    // Settings level, a closed choice, or the restored screen. An unrelated
    // repaint with the same level never advances the ladder.
    await waitForFrame(
      client,
      next => {
        if (!next.includes('Settings ·')) return true
        const nextLevel = settingsLevel(next)
        if (nextLevel !== level) return true
        return choiceOpen && !settingsChoiceOpen(next)
      },
      `${label}: Settings level change`,
      10_000,
    )
  }
  // The Settings fullscreen lease can paint the ordinary composer one frame
  // before the restored main screen/input route. A `/exit` submitted then is
  // eaten by the still-releasing workspace route: no coordinator request, no
  // refusal log and no exit. Require the sessionless main screen, then prove
  // the composer owns input with one harmless editable character before the
  // single `/exit` submit. This is a readiness probe, never a mutation retry.
  await waitForFrame(
    client,
    frame => !frame.includes('Settings ·')
      && frame.includes('type a message to start a session')
      && frame.includes('❯'),
    `${label}: restored sessionless screen`,
    60_000,
  )
  await client.type('x')
  await waitForFrame(
    client,
    frame => matchesKnownDraft(composerDraft(frame), 'x'),
    `${label}: restored composer input seat`,
    30_000,
  )
  const cleared = await client.clearComposerDraft('x')
  expect(cleared.ok, `${label}: the known test draft did not clear`).toBe(true)
  await waitForComposer(client, `${label}: after Settings`)
}

async function saveBackendThroughUi(
  client: SplitProcessClient,
  target: 'Direct' | 'Daemon',
  label: string,
): Promise<void> {
  await openSettings(client, label)
  await openHostCategory(client, label)
  const current = target === 'Direct' ? 'Daemon' : 'Direct'
  const detail = await openBackendDetail(client, current, `${label}: before save`)
  assertBackendDetail(detail, label)
  await openBackendChoice(client, label)
  await chooseBackendCandidate(client, target, label)
  await closeSettings(client, label)
}

async function openFreshBackendDetail(
  client: SplitProcessClient,
  expected: 'Direct' | 'Daemon',
  label: string,
): Promise<string> {
  await openSettings(client, label)
  await openHostCategory(client, label)
  const detail = await openBackendDetail(client, expected, label)
  assertBackendDetail(detail, label)
  await closeSettings(client, label)
  return detail
}

async function waitForHostStopConfirm(client: SplitProcessClient, label: string): Promise<string> {
  const confirm = await waitForFrame(
    client,
    frame => frame.includes('Leave daemon Host running and exit')
      && frame.includes('Stop daemon Host and exit')
      && frame.includes('Stay in the TUI'),
    `${label}: whole-Host stop confirm`,
    90_000,
  )
  expect(confirm, `${label}: the whole-Host stop confirm title`).toContain(
    'Exit this daemon Client · Backend preference is now Direct',
  )
  expect(confirm, `${label}: the whole-Host stop risk statement`).toContain(
    'Stopping the Profile Host interrupts work',
  )
  return confirm
}

async function exitThroughHostStopConfirm(
  client: SplitProcessClient,
  choice: 'leave' | 'stop',
  label: string,
): Promise<void> {
  await client.submit('/exit')
  const confirm = await waitForHostStopConfirm(client, label)
  expect(
    selected(confirm, 'Leave daemon Host running and exit'),
    `${label}: Leave is the painted safe default`,
  ).toBe(true)
  if (choice === 'leave') {
    await client.press('Enter')
    return
  }
  await client.press('Down')
  await waitForFrame(
    client,
    frame => selected(frame, 'Stop daemon Host and exit'),
    `${label}: Stop focus`,
    10_000,
  )
  await client.press('Enter')
}

function assertNoClientFailureRecords(client: SplitProcessClient, label: string): void {
  const failures = client.readRecords()
    .filter(record => record.m4a0 === 'failure' || record.m4a0 === 'cleanup-failure')
    .map(record => ({ kind: record.m4a0, code: record.code ?? null }))
  expect(failures, `${label}: the Client reported a terminal failure`).toEqual([])
}

function requireClientLog(scene: SplitProcessScene, client: SplitProcessClient, label: string): string {
  const path = join(scene.installation.dshHome, 'logs', 'pi-tui-runtime', 'client', `runtime-${String(client.ready.businessPid)}.log`)
  expect(existsSync(path), `${label}: the private Client diagnostics log is missing`).toBe(true)
  return readFileSync(path, 'utf8')
}

interface HostIdentitySnapshot {
  files: ReturnType<typeof readScopeFiles>
  identity: Record<string, any>
  kernelJson: string
  scopeId: string
  instanceId: string
  buildId: string
  hostPid: number
}

async function authenticateHost(
  scene: SplitProcessScene,
  host: SplitProcessHostHandle,
  label: string,
): Promise<HostIdentitySnapshot> {
  const localHost = host.ready.localHost
  expect(localHost, `${label}: the Host published no authenticated localHost identity`).toBeDefined()
  const files = readScopeFiles(scene.installation.dshHome, scene.scope.scopeId)
  expect(files.registry.scopeId, `${label}: the published scope`).toBe(scene.scope.scopeId)
  expect(files.registry.hostPid, `${label}: the published Host PID`).toBe(localHost.hostPid)
  const cookie = await exchangeCookie(localHost.origin, files.launch)
  const identity = await readAuthenticatedIdentity(localHost.origin, cookie, `${label}: authenticated identity`)
  assertClientHostMatchesPublished(identity.identity as never, files.registry as never, `${label}: authenticated identity`)
  assertPublishedHostMatchesKernel(files.registry as never, `${label}: published kernel identity`)
  return {
    files,
    identity: identity.identity,
    kernelJson: JSON.stringify(publishedKernelIdentity(files.registry as never)),
    scopeId: files.registry.scopeId,
    instanceId: files.registry.instanceId,
    buildId: files.registry.buildId,
    hostPid: files.registry.hostPid,
  }
}

function assertSameHostKernel(before: HostIdentitySnapshot, after: HostIdentitySnapshot, label: string): void {
  expect(after.scopeId, `${label}: scope`).toBe(before.scopeId)
  expect(after.instanceId, `${label}: instance`).toBe(before.instanceId)
  expect(after.buildId, `${label}: build`).toBe(before.buildId)
  expect(after.hostPid, `${label}: Host PID`).toBe(before.hostPid)
  expect(after.kernelJson, `${label}: exact kernel birth`).toBe(before.kernelJson)
}

function assertClientReadyOnHost(
  client: SplitProcessClient,
  host: SplitProcessHostHandle,
  label: string,
): void {
  const localHost = host.ready.localHost
  expect(client.ready.transport, `${label}: transport`).toBe('connected')
  expect(client.ready.surfaceMounted, `${label}: surface mounted`).toBe(true)
  expect(client.ready.sessionOpen, `${label}: sessionless Client`).toBe(false)
  expect(client.ready.hostPid, `${label}: Host PID`).toBe(localHost.hostPid)
  expect(client.ready.instanceId, `${label}: Host instance`).toBe(localHost.instanceId)
  expect(client.ready.scopeId, `${label}: Host scope`).toBe(localHost.scopeId)
  expect(client.ready.buildId, `${label}: Host build`).toBe(localHost.buildId)
}

function assertUiStoppedHostFacts(facts: SplitProcessUiStoppedHostFacts, label: string): void {
  expect(facts.exit, `${label}: the Host close`).toEqual({ code: 0, signal: null })
  expect(facts.stopRequested, `${label}: exactly ONE official SIGTERM stop request`).toEqual({
    signal: 'SIGTERM',
    records: 1,
  })
  expect(['gone', 'reused'], `${label}: the old kernel identity is terminal`).toContain(facts.identityState)
  expect(facts.groupMembers, `${label}: no live Host group member`).toBe(0)
  expect(facts.registry, `${label}: current registry material`).toBe('absent')
  expect(facts.launch, `${label}: current launch material`).toBe('absent')
  expect(facts.hostSeatHeld, `${label}: Host kernel seat`).toBe(false)
  expect(facts.adminSeatHeld, `${label}: admin seat`).toBe(false)
  expect(facts.service, `${label}: Profile service definition`).toBe('absent')
}

test.skipIf(process.platform !== 'linux')(
  'leaves the shared Host running and stops only the confirmed Profile from the real exit UI',
  async () => {
    const sceneS = await createSplitProcessScene()
    let sceneT: SplitProcessScene | undefined
    let primary: unknown
    try {
      // S: one ordinary daemonUiControl Host with the persisted startup backend
      // seeded to Daemon BEFORE the Host exists.
      seedStartupBackend(sceneS, 'daemon')
      const hostH1 = await sceneS.startHost({ daemonUiControl: true })
      expect(hostH1.daemonUiControl, 'S Host did not record the daemonUiControl admission').toBe(true)
      const h1Before = await authenticateHost(sceneS, hostH1, 'shared Host')
      await sceneS.hostStatus(hostH1)

      // T: an independent Profile Host that must survive H1's product stop.
      sceneT = await createSplitProcessScene()
      const hostH2 = await sceneT.startHost()
      const h2Before = await authenticateHost(sceneT, hostH2, 'isolated Host')
      await sceneT.hostStatus(hostH2)
      expect(sceneS.scope.scopeId, 'S and T share one Host scope').not.toBe(sceneT.scope.scopeId)
      expect(sceneS.installation.dshHome, 'S and T share one DSH home').not.toBe(sceneT.installation.dshHome)
      expect(sceneS.scopeDir, 'S and T share one scope directory').not.toBe(sceneT.scopeDir)
      expect(hostH1.ready.localHost.hostPid, 'S and T share one Host PID').not.toBe(hostH2.ready.localHost.hostPid)
      // Both Hosts are REALLY live in the same interval: H1's exact identity is
      // authenticated again while H2 is live.
      const h1Concurrent = await authenticateHost(sceneS, hostH1, 'shared Host concurrent with H2')
      assertSameHostKernel(h1Before, h1Concurrent, 'shared Host concurrent with H2')

      // B starts first and stays attached to H1; A is the ordinary Client that
      // performs the real Settings and exit journey.
      const clientB = await sceneS.startClient({
        label: 'sibling',
        terminal: 'host-stop-disconnect',
        ...clientDirectories(sceneS, 'sibling'),
      })
      expect(clientB.terminalKind).toBe('host-stop-disconnect')
      assertClientReadyOnHost(clientB, hostH1, 'sibling Client')
      await waitForComposer(clientB, 'sibling Client')

      const clientA = await sceneS.startClient({
        label: 'leaving',
        ...clientDirectories(sceneS, 'leaving'),
      })
      assertClientReadyOnHost(clientA, hostH1, 'leaving Client')
      await waitForComposer(clientA, 'leaving Client')

      // A: verified daemon -> direct, then Leave. The shared Host, B and H2 must
      // all survive with their exact identities.
      await saveBackendThroughUi(clientA, 'Direct', 'leaving Client daemon->direct')
      const h1AfterSave = await authenticateHost(sceneS, hostH1, 'shared Host after the leaving save')
      assertSameHostKernel(h1Before, h1AfterSave, 'shared Host after the leaving save')
      expect((await clientB.state()).exited, 'sibling Client exited after the leaving save').toBe(false)
      await waitForComposer(clientB, 'sibling Client after the leaving save')
      const h2AfterLeave = await authenticateHost(sceneT, hostH2, 'isolated Host after the leaving save')
      assertSameHostKernel(h2Before, h2AfterLeave, 'isolated Host after the leaving save')

      await exitThroughHostStopConfirm(clientA, 'leave', 'leaving Client')
      const aExit = await clientA.waitForExit(EXIT_TIMEOUT_MS)
      expect(aExit.code, 'leaving Client native exit').toBe(0)
      expect(aExit.signal, 'leaving Client native exit signal').toBeNull()
      const aClosed = await clientA.close({ observeExitHint: true })
      expect(aClosed.exitHint, 'leaving Client post-exit hint').toBe('left-running')
      assertNoClientFailureRecords(clientA, 'leaving Client')
      expect(
        requireClientLog(sceneS, clientA, 'leaving Client').includes(RELEASE_BEFORE_STOP),
        'leaving Client ran a Stop transport release on the Leave path',
      ).toBe(false)

      const h1AfterLeave = await authenticateHost(sceneS, hostH1, 'shared Host after the leaving exit')
      assertSameHostKernel(h1Before, h1AfterLeave, 'shared Host after the leaving exit')
      await sceneS.hostStatus(hostH1)
      expect((await clientB.state()).exited, 'sibling Client exited after the leaving exit').toBe(false)
      await waitForComposer(clientB, 'sibling Client after the leaving exit')
      const h2AfterA = await authenticateHost(sceneT, hostH2, 'isolated Host after the leaving exit')
      assertSameHostKernel(h2Before, h2AfterA, 'isolated Host after the leaving exit')

      // A2: fresh Client on the SAME H1; restore Daemon (dismiss Setup) and then save
      // Direct again so THIS Client earns the real conversion intent.
      const clientA2 = await sceneS.startClient({
        label: 'confirming',
        ...clientDirectories(sceneS, 'confirming'),
      })
      assertClientReadyOnHost(clientA2, hostH1, 'confirming Client')
      await openFreshBackendDetail(clientA2, 'Direct', 'confirming Client fresh Direct')
      await saveBackendThroughUi(clientA2, 'Daemon', 'confirming Client direct->daemon')
      await saveBackendThroughUi(clientA2, 'Direct', 'confirming Client daemon->direct')
      const h1BeforeStop = await authenticateHost(sceneS, hostH1, 'shared Host before the confirming Stop')
      assertSameHostKernel(h1Before, h1BeforeStop, 'shared Host before the confirming Stop')
      expect((await clientB.state()).exited, 'sibling Client exited before the confirming Stop').toBe(false)
      const h2BeforeStop = await authenticateHost(sceneT, hostH2, 'isolated Host before the confirming Stop')
      assertSameHostKernel(h2Before, h2BeforeStop, 'isolated Host before the confirming Stop')

      await exitThroughHostStopConfirm(clientA2, 'stop', 'confirming Client')
      const a2Exit = await clientA2.waitForExit(EXIT_TIMEOUT_MS)
      expect(a2Exit.code, 'confirming Client native exit').toBe(0)
      expect(a2Exit.signal, 'confirming Client native exit signal').toBeNull()
      const a2Closed = await clientA2.close({ observeExitHint: true })
      expect(a2Closed.exitHint, 'confirming Client post-exit hint').toBe('stopped')
      assertNoClientFailureRecords(clientA2, 'confirming Client')
      const a2Log = requireClientLog(sceneS, clientA2, 'confirming Client')
      expect(
        a2Log.includes(RELEASE_BEFORE_STOP),
        'confirming Client did not release the Remote transport before the real admin stop',
      ).toBe(true)
      expect(
        a2Log.includes('remote transport release failed before the daemon host stop'),
        'confirming Client transport release failed before the admin stop',
      ).toBe(false)

      // The Host terminal is observed, never performed, by the test owner.
      const stoppedFacts = await sceneS.observeUiStoppedHost(hostH1, clientA2)
      assertUiStoppedHostFacts(stoppedFacts, 'shared Host')
      expect(stoppedFacts.hostId, 'the observed shared Host identity').toBe(hostH1.hostId)

      // B is the unsolicited sibling: the Host disappearance is a REAL failure,
      // never a confirmed Stop.
      const bExit = await clientB.waitForExit(90_000)
      expect(bExit.code, 'sibling Client native exit').toBe(1)
      expect(bExit.signal, 'sibling Client native exit signal').toBeNull()
      const bClosed = await clientB.close()
      expect(bClosed.code, 'sibling Client close').toBe(1)
      expect(bClosed.signal, 'sibling Client close signal').toBeNull()
      const bFailure = clientB.readRecords().find(record => record.m4a0 === 'failure')
      expect(bFailure?.code, 'sibling Client terminal failure').toBe('LOCAL_FILE_UNSAFE')

      // T's H2 never moved: same scope, instance, build, PID and kernel birth.
      const h2AfterStop = await authenticateHost(sceneT, hostH2, 'isolated Host after the shared Host Stop')
      assertSameHostKernel(h2Before, h2AfterStop, 'isolated Host after the shared Host Stop')
      await sceneT.hostStatus(hostH2)

      await sceneS.report('daemon-ui-leave-stop', {
        h1: {
          scopeId: h1Before.scopeId,
          instanceId: h1Before.instanceId,
          buildId: h1Before.buildId,
          hostPid: h1Before.hostPid,
        },
        h2: {
          scopeId: h2Before.scopeId,
          instanceId: h2Before.instanceId,
          buildId: h2Before.buildId,
          hostPid: h2Before.hostPid,
        },
        a: { exit: aExit.code, hint: aClosed.exitHint },
        a2: { exit: a2Exit.code, hint: a2Closed.exitHint },
        b: { exit: bExit.code, failure: bFailure?.code ?? null },
        stopped: stoppedFacts,
      })

      // Only T's still-live ordinary Host may be shut down by the test owner,
      // AFTER every business fact above is complete.
      await sceneT.stopHost(hostH2)
      await sceneT.dispose()
      sceneT = undefined
    } catch (error) {
      primary = error
      throw error
    } finally {
      const errors: Error[] = []
      try {
        await sceneS.dispose()
      } catch (error) {
        errors.push(asError(error))
      }
      if (sceneT !== undefined) {
        try {
          await sceneT.dispose()
        } catch (error) {
          errors.push(asError(error))
        }
      }
      if (primary !== undefined) {
        if (errors.length > 0) {
          throw new AggregateError([primary, ...errors], 'the leave-stop journey failed and its Scene cleanup also failed')
        }
        // Keep the original primary error; there is no cleanup failure to add.
      } else if (errors.length > 0) {
        throw new AggregateError(errors, 'the leave-stop journey passed but its Scene cleanup failed')
      }
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'refuses stale daemon Host stop decisions on fresh reads without stopping the live Host',
  async () => {
    const scene = await createSplitProcessScene()
    let primary: unknown
    try {
      seedStartupBackend(scene, 'direct')
      const host = await scene.startHost({ daemonUiControl: true })
      expect(host.daemonUiControl, 'the shared Host did not record the daemonUiControl admission').toBe(true)
      const before = await authenticateHost(scene, host, 'shared Host')
      await scene.hostStatus(host)

      const clientA = await scene.startClient({
        label: 'stale-before-offer',
        settingsFault: 'backend-stale-event',
        ...clientDirectories(scene, 'stale-before-offer'),
      })
      assertClientReadyOnHost(clientA, host, 'stale-before-offer Client')
      const clientB = await scene.startClient({
        label: 'peer',
        ...clientDirectories(scene, 'peer'),
      })
      assertClientReadyOnHost(clientB, host, 'peer Client')

      // A earns the real conversion intent while its own mirror follows its own
      // writes: Direct -> Daemon (dismiss Setup) -> Direct.
      await saveBackendThroughUi(clientA, 'Daemon', 'stale-before-offer Client direct->daemon')
      await saveBackendThroughUi(clientA, 'Direct', 'stale-before-offer Client daemon->direct')
      expect(
        requireClientLog(scene, clientA, 'stale-before-offer Client initial').includes(FRESH_READ_REFUSAL),
        'stale-before-offer Client recorded a refusal before any stale setting existed',
      ).toBe(false)

      // PRE-OPEN CUT: B's real verified Daemon save is visible to the Host but
      // suppressed from A's mirror. A's re-opened Backend Detail must still paint
      // Direct and stay editable; no Refresh is allowed.
      await saveBackendThroughUi(clientB, 'Daemon', 'peer Client daemon')
      const staleDetail = await openFreshBackendDetail(clientA, 'Direct', 'stale-before-offer Client stale pre-open')
      expect(
        /Enter choose|Change \[Enter\]/u.test(staleDetail),
        'stale-before-offer Client stale Backend Detail is not editable',
      ).toBe(true)

      await clientA.submit('/exit')
      const aExit = await clientA.waitForExit(EXIT_TIMEOUT_MS)
      expect(aExit.code, 'stale-before-offer Client refused-Stop native exit').toBe(0)
      expect(aExit.signal, 'stale-before-offer Client refused-Stop native exit signal').toBeNull()
      const aClosed = await clientA.close({ observeExitHint: true })
      expect(aClosed.exitHint, 'stale-before-offer Client post-exit hint').toBe('left-running')
      assertNoClientFailureRecords(clientA, 'stale-before-offer Client')
      const aLog = requireClientLog(scene, clientA, 'stale-before-offer Client refusal')
      expect(
        aLog.includes(FRESH_READ_REFUSAL),
        'stale-before-offer Client did not perform the positive fresh-read refusal',
      ).toBe(true)
      expect(
        aLog.includes(RELEASE_BEFORE_STOP),
        'stale-before-offer Client ran a Stop transport release after the pre-open refusal',
      ).toBe(false)

      const afterPreOpen = await authenticateHost(scene, host, 'shared Host after pre-open refusal')
      assertSameHostKernel(before, afterPreOpen, 'shared Host after pre-open refusal')
      expect((await clientB.state()).exited, 'peer Client exited after the stale-before-offer refusal').toBe(false)
      await waitForComposer(clientB, 'peer Client after the stale-before-offer refusal')
      // The live no-stop negative: a correlated official status read on the
      // opted Host must still see NO stop-requested admission for its PID.
      await scene.hostStatus(host)

      // ACCEPT-TIME CUT: a fresh stale-mirror A2 saves Direct, so its `/exit`
      // confirm MUST open on a real Direct fresh read; only then B reverts the
      // Profile to Daemon. The already-open confirm stays the old decision and
      // the accept-time fresh read refuses it.
      const clientA2 = await scene.startClient({
        label: 'stale-at-accept',
        settingsFault: 'backend-stale-event',
        ...clientDirectories(scene, 'stale-at-accept'),
      })
      assertClientReadyOnHost(clientA2, host, 'stale-at-accept Client')
      await openFreshBackendDetail(clientA2, 'Daemon', 'stale-at-accept Client fresh Daemon')
      await saveBackendThroughUi(clientA2, 'Direct', 'stale-at-accept Client daemon->direct')

      await clientA2.submit('/exit')
      const confirm = await waitForHostStopConfirm(clientA2, 'stale-at-accept Client')
      expect(
        selected(confirm, 'Leave daemon Host running and exit'),
        'stale-at-accept Client confirm lost its safe default',
      ).toBe(true)

      // Positive control is now on screen: B really reverts the Host to Daemon.
      await saveBackendThroughUi(clientB, 'Daemon', 'peer Client daemon revert')
      const stillOpen = await waitForFrame(
        clientA2,
        frame => frame.includes('Leave daemon Host running and exit')
          && frame.includes('Stop daemon Host and exit'),
        'stale-at-accept Client confirm after the peer revert',
        10_000,
      )
      expect(selected(stillOpen, 'Leave daemon Host running and exit'), 'stale-at-accept Client confirm default changed').toBe(true)
      await clientA2.press('Down')
      await waitForFrame(
        clientA2,
        frame => selected(frame, 'Stop daemon Host and exit'),
        'stale-at-accept Client Stop focus',
        10_000,
      )
      await clientA2.press('Enter')

      const a2Exit = await clientA2.waitForExit(EXIT_TIMEOUT_MS)
      expect(a2Exit.code, 'stale-at-accept Client refused-Stop native exit').toBe(0)
      expect(a2Exit.signal, 'stale-at-accept Client refused-Stop native exit signal').toBeNull()
      const a2Closed = await clientA2.close({ observeExitHint: true })
      expect(a2Closed.exitHint, 'stale-at-accept Client post-exit hint').toBe('left-running')
      assertNoClientFailureRecords(clientA2, 'stale-at-accept Client')
      const a2Log = requireClientLog(scene, clientA2, 'stale-at-accept Client refusal')
      expect(
        a2Log.includes(FRESH_READ_REFUSAL),
        'stale-at-accept Client did not refuse the accept-time stale stop on a fresh read',
      ).toBe(true)
      expect(
        a2Log.includes(RELEASE_BEFORE_STOP),
        'stale-at-accept Client ran a Stop transport release after the accept-time refusal',
      ).toBe(false)

      const afterAcceptTime = await authenticateHost(scene, host, 'shared Host after accept-time refusal')
      assertSameHostKernel(before, afterAcceptTime, 'shared Host after accept-time refusal')
      await scene.hostStatus(host)
      expect((await clientB.state()).exited, 'peer Client exited after the stale-at-accept refusal').toBe(false)
      await waitForComposer(clientB, 'peer Client after the stale-at-accept refusal')

      await scene.report('daemon-ui-stale-refusal', {
        h3: {
          scopeId: before.scopeId,
          instanceId: before.instanceId,
          buildId: before.buildId,
          hostPid: before.hostPid,
        },
        preOpen: { hint: aClosed.exitHint, refusal: true, release: false },
        acceptTime: { hint: a2Closed.exitHint, refusal: true, release: false },
      })

      // B only performed direct -> daemon saves, so it has no Stop intent and
      // leaves normally; then the test owner shuts down the still-live H3.
      await clientB.exitGracefully()
      expect(clientB.closed, 'peer Client did not close through its normal detach').toBe(true)
      await scene.stopHost(host)
    } catch (error) {
      primary = error
      throw error
    } finally {
      try {
        await scene.dispose()
      } catch (cleanupError) {
        if (primary !== undefined) {
          throw new AggregateError(
            [primary, cleanupError],
            'the stale-refusal journey failed and its Scene cleanup also failed',
          )
        }
        throw cleanupError
      }
    }
  },
)
