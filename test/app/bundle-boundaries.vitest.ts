/**
 * S4-D3 B02–B14 terminal boundaries (D3-6): the REAL rc.2 Host catalog travels
 * through the ONE shared mapping → D1 classifier/model → the MOUNTED Plugin
 * Manager workspace, where the bounded capability copy and the allowed
 * actions are read from the actual frame. The retired B01 profile no longer
 * carries a boundary (rc.2 promotes Team to the base layer), the web-only
 * bundles stay WEB_ONLY, B13/B14 stay missing Install-only and carry their
 * verified one-shot/provider boundaries, and no Team/Discover/mic/Inspector
 * page is invented.
 *
 * `PRODUCTION PREREQUISITES REPRODUCED`: the published rc.2 installation
 * catalog (the official plugin-manager service over a real profile root), the
 * shared Direct adapter/mapping, the real controller and workspace panel and
 * the real TuiApp Alt-Screen lease.
 * `TEST STAND-INS`: the ephemeral profile/installation fixture and the
 * VirtualTerminal; no network, credentials or real package install.
 * `DELIBERATELY ABSENT`: the user's real Profile, public registries and the
 * physical terminal.
 * @module @xmoon76/dsh-pi-tui/bundle-boundaries.test
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import PluginManager, { type BundleInfo } from '@deepseek-ai/dsh-plugin-manager'
import { mkdirSync, writeFileSync } from 'node:fs'
import { EXPERIMENTAL_BUNDLES, OFFICIAL_ON_DEMAND_CATALOG, OPTIONAL_BUNDLES } from '@deepseek-ai/dsh-official-bundles'
import {
  EXPERIMENTAL_BUNDLE_IDS,
  classifyPluginPackages,
  type PluginClassificationInput,
} from '../../src/app/plugin-manager/classify.ts'
import { buildPluginDetailView, buildPluginManagerModel, bundleValue } from '../../src/app/plugin-manager/model.ts'
import { detachPluginManagerSnapshot } from '../../src/runtime/plugin-manager-mapping.ts'
import type { PluginManagerPort } from '../../src/runtime/plugin-manager-port.ts'
import { PluginManagerController } from '../../src/app/plugin-manager/controller.ts'
import { PluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { disposeContext } from '../support/runner-harness.ts'
import { plain } from '../support/plugin-workspace-harness.ts'

const ON_DEMAND = OFFICIAL_ON_DEMAND_CATALOG.map(entry => entry.packageName)
/** The release-added Experimental members in Host catalog order: they are
 *  appended after the frozen B02–B14 order, not interleaved with it. */
const RELEASE_ONLY_EXPERIMENTAL = [...OPTIONAL_BUNDLES, ...ON_DEMAND]
  .filter(name => EXPERIMENTAL_BUNDLES.has(name) && !EXPERIMENTAL_BUNDLE_IDS.includes(name))

function seedProfile(workRoot: string): Record<string, unknown> {
  const profileDir = join(workRoot, 'profile')
  const installationDir = join(workRoot, 'installation')
  const installAnchor = join(installationDir, 'package.json')
  const profilePatchPath = join(profileDir, 'cordis.patch.yml')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(installationDir, { recursive: true })
  writeFileSync(installAnchor, JSON.stringify({
    name: 's4-d3-boundaries-installation',
    private: true,
    dependencies: Object.fromEntries(OPTIONAL_BUNDLES.map(name => [name, '0.2.1-rc.2'])),
  }, null, 2))
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 's4-d3-boundaries-profile',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [], patch: 'cordis.patch.yml' } },
  }, null, 2))
  writeFileSync(profilePatchPath, '[]\n')
  for (const name of OPTIONAL_BUNDLES) {
    const dir = join(profileDir, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name,
      version: '0.2.1-rc.2',
      private: true,
      // Input fact from the official package manifest: CUA is darwin-only.
      dsh: { bundle: { patch: [], ...(name === '@deepseek-ai/dsh-cua-bundle' ? { platforms: ['darwin'] } : {}) } },
    }, null, 2))
  }
  return {
    name: 's4-d3-boundaries',
    dir: profileDir,
    patchPath: profilePatchPath,
    installAnchor,
    cwd: workRoot,
    home: workRoot,
    startedBundles: [],
    overlays: [],
    telemetryDisabledEnv: undefined,
  }
}

const SURFACE_HINTS: Readonly<Record<string, RegExp>> = {
  '@deepseek-ai/dsh-experimental-voice-input-bundle': /browser microphone UI is not available/u,
  '@deepseek-ai/dsh-experimental-auto-review': /official permission preset/u,
  '@deepseek-ai/dsh-experimental-inspector-profile': /no PiTui inspection page/u,
  '@deepseek-ai/dsh-experimental-tool-worktree': /create_worktree is a Host tool/u,
  '@deepseek-ai/dsh-experimental-cot-translation-bundle': /not translated reasoning/u,
  '@deepseek-ai/dsh-experimental-terminal-bundle': /terminal_\* tools/u,
  '@deepseek-ai/dsh-experimental-session-search': /return results as Tool output/u,
  '@deepseek-ai/dsh-experimental-session-titles-bundle': /updates existing Session\/title surfaces/u,
  '@deepseek-ai/dsh-experimental-badge-skill-bundle': /dsh-badge is a Host Skill provider/u,
  '@deepseek-ai/dsh-experimental-ralph-bundle': /foreground tool/u,
  '@deepseek-ai/dsh-experimental-plugin-market-bundle': /no PiTui Discover page/u,
  '@deepseek-ai/dsh-subagent-codex': /one-shot Codex subagent tool/u,
  '@deepseek-ai/dsh-subagent-claude-code': /one-shot Claude Code subagent tool/u,
}

test('the real Host catalog paints the 13 verified B02–B14 boundaries through the mounted Plugin Manager', { timeout: 120_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('s4-d3-boundaries-')
  const profileContext = seedProfile(workRoot)
  const ctx = new Context()
  life.defer(() => disposeContext(ctx))
  ctx.provide('profileContext', profileContext as never)
  await ctx.plugin(Loader)
  await ctx.plugin(PluginManager, {})
  const service = ctx.get('pluginManager') as unknown as {
    listBundles(): Promise<unknown>
    listPlugins(): Promise<unknown>
    registries(): Promise<unknown>
    listVersionExemptions(): Promise<unknown>
    inspect(spec: string, registry?: string | null, signal?: AbortSignal): Promise<unknown>
    setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
    setPluginEnabled(id: string, enabled: boolean): Promise<unknown>
    removeBundle(name: string): Promise<unknown>
    startInstall(request: unknown): Promise<unknown>
    waitForInstall(requestId: string): Promise<unknown>
    cancelInstall(requestId: string): Promise<unknown>
    listVersions(name: string, signal?: AbortSignal): Promise<unknown>
    updateBundle(name: string, version: string, registry: string | null, requestId: string): Promise<unknown>
  }
  const port: PluginManagerPort = {
    snapshot: async () => detachPluginManagerSnapshot({
      bundles: await service.listBundles() as BundleInfo[],
      plugins: await service.listPlugins() as never,
      registries: await service.registries() as never,
      exemptions: await service.listVersionExemptions() as never,
    }),
    inspect: async (spec, registry, signal) => await service.inspect(spec, registry, signal) as never,
    setBundleEnabled: async (name, enabled) => await service.setBundleEnabled(name, enabled) as never,
    setPluginEnabled: async (id, enabled) => await service.setPluginEnabled(id, enabled) as never,
    removeBundle: async (name) => await service.removeBundle(name) as never,
    startInstall: async (request) => await service.startInstall(request) as never,
    waitForInstall: async (requestId) => await service.waitForInstall(requestId) as never,
    cancelInstall: async (requestId) => await service.cancelInstall(requestId) as never,
    subscribeInstall: () => () => {},
    listVersions: async (name, signal) => await service.listVersions(name, signal) as never,
    updateBundle: async (name, version, registry, requestId) => await service.updateBundle(name, version, registry, requestId) as never,
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }

  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  const controller = new PluginManagerController(port, {
    requestRender: () => app.requestRender(),
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  })
  const panel = new PluginManagerWorkspacePanel(controller, {
    requestRender: () => app.requestRender(),
    onCopy: () => {},
    onYieldNavigation: () => {},
  }, { onDispose: () => {} })
  // The Plugin Manager is a CHILD of the ONE Settings workspace lease: the
  // real deep link selects Plugins and the real page factory mounts the page.
  const settings = app.openSettingsWorkspace(
    { readSnapshot: () => ({ configReadiness: 'ready', rows: [], capturedAt: Date.now() }) },
    {
      aboutVersionFacts: { tui: 'test-bundle', dsh: undefined },
      initialCategory: 'plugins',
      onOpenPlugins: () => {
        controller.open()
        return panel
      },
    },
  )
  life.defer(() => { try { settings.close() } catch {} try { app.dispose() } catch {} controller.dispose() })
  const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 60_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise<void>(resolve => setTimeout(resolve, 10))
      await vt.waitForRender()
    }
    throw new Error(`timed out waiting for ${label}: ${plain(vt.getViewport())}`)
  }
  await vt.waitForRender()
  await waitFor(() => plain(vt.getViewport()).includes('Settings · Plugins'), 'the deep link uses the ONE Settings workspace')

  /** The DETAIL column of the embedded dual frame, whitespace-normalized. In a
   *  dual frame a plain row-wise flatten would interleave the List column with
   *  the Details column, so the pane is sliced from its real split. */
  const rawDetail = (): string => {
    const split = panel.contentLayout()
    const lines = vt.getViewport().map(line => plain([line]))
    if (!split.dual) return lines.join('\n')
    const start = split.leftWidth + 2
    return lines.map(line => line.slice(start)).join('\n')
  }
  const detailFrame = (): string => rawDetail().replace(/\s+/gu, ' ')
  // The catalog is the COMPLETE official roster (shipped Optional bundles +
  // on-demand catalog entries); the B02–B14 UI boundaries below are the
  // TUI's own verified subset, not the catalog size.
  await waitFor(() => controller.model().cards.length === OPTIONAL_BUNDLES.length + ON_DEMAND.length,
    'the real Host catalog read')
  assert.deepEqual(controller.model().sections.at(-1)!.cards.map(card => card.name),
    [...EXPERIMENTAL_BUNDLE_IDS, ...RELEASE_ONLY_EXPERIMENTAL])

  // Walk the Experimental tail from B14 backwards using the REAL keys: the
  // Detail is painted for each exact identity and its bounded facts survive.
  // Selection is EXPLICIT (the page's own search seat) because the Host's
  // default listing legitimately hides several Optional bundles.
  for (let index = EXPERIMENTAL_BUNDLE_IDS.length - 1; index >= 0; index -= 1) {
    const name = EXPERIMENTAL_BUNDLE_IDS[index]!
    vt.sendInput('/')
    vt.sendInput('\x1b') // clear any previous query
    vt.sendInput('/')
    for (const character of name) vt.sendInput(character)
    vt.sendInput('\r')
    await vt.waitForRender()
    assert.equal(panel.selectedCardValue(), `bundle:${name}`, `the explicit search selects ${name}`)
    vt.sendInput('\r')
    await waitFor(() => plain(vt.getViewport()).includes('Official DSH catalog entry'), `the ${name} Detail`)
    // The Detail column wraps cleanly; the existing PgUp/PgDn scroll reveals
    // the full bounded copy of the SAME painted pane. Every painted frame is
    // accumulated: an affordance is proven by a frame that really painted it.
    let paintedUnion = detailFrame()
    for (let page = 0; page < 10 && !paintedUnion.includes('TUI surface'); page += 1) {
      vt.sendInput('\x1b[6~')
      await vt.waitForRender()
      paintedUnion += `\n${detailFrame()}`
    }
    for (let page = 0; page < 10 && !SURFACE_HINTS[name]!.test(paintedUnion); page += 1) {
      vt.sendInput('\x1b[6~')
      await vt.waitForRender()
      paintedUnion += `\n${detailFrame()}`
    }
    // The bounded copy is proven by a frame that REALLY painted it: the
    // accumulated detail frames of this card, never a later page position.
    const frame = detailFrame()
    assert.match(paintedUnion, SURFACE_HINTS[name]!, `${name} surfaces its exact boundary:\n${paintedUnion}\ncurrent:\n${frame}`)
    if (ON_DEMAND.includes(name)) {
      // Accumulate the paged frames too: the evidence is a frame that painted
      // the copy, never the pane's final scroll position.
      for (let page = 0; page < 10 && !/no Continue\/Resume/u.test(paintedUnion); page += 1) {
        vt.sendInput('\x1b[6~')
        await vt.waitForRender()
        paintedUnion += `\n${detailFrame()}`
      }
      const external = paintedUnion
      assert.match(external, /no Continue\/Resume/u, `${name} states its verified one-shot boundary`)
      assert.doesNotMatch(external, /EXTERNAL_UNVERIFIED/u, `${name} no longer claims an unqualified native start`)
      // The Action block sits below the bounded facts: page until the frame
      // really paints it (it must be reachable, never merely claimable).
      for (let page = 0; page < 10 && !paintedUnion.includes('Install…'); page += 1) {
        vt.sendInput('\x1b[6~')
        await vt.waitForRender()
        paintedUnion += `\n${detailFrame()}`
      }
      assert.match(paintedUnion, /Install…/u, `${name} offers the official Install action`)
      assert.doesNotMatch(paintedUnion, /> Enable…/u, `${name} is missing and never offers Enable`)
    } else {
      assert.doesNotMatch(frame, /no Continue\/Resume/u, `${name} is not an external subagent`)
    }
    vt.sendInput('\x1b') // leave Details
    await vt.waitForRender()
  }
  assert.deepEqual(controller.model().cards.filter(card => card.section === 'experimental').map(card => card.name),
    [...EXPERIMENTAL_BUNDLE_IDS, ...RELEASE_ONLY_EXPERIMENTAL],
    'the real Host snapshot kept the frozen B02–B14 order and appended the release members')

  // Catalog identity and section classification are independently covered by the mounted real Host read above.
  const snapshot = detachPluginManagerSnapshot({
    bundles: await service.listBundles() as BundleInfo[],
    plugins: [],
    registries: { registry: null, fallbackRegistries: [], resolved: null },
    exemptions: { exemptions: {}, warnings: [] },
  })
  const inputs: PluginClassificationInput[] = snapshot.bundles.map(bundle => ({
    key: bundleValue(bundle.name),
    bundleName: bundle.name,
    entryIds: [],
    official: bundle.official,
    availability: bundle.availability,
    installed: bundle.installed,
  }))
  const model = buildPluginManagerModel(snapshot, classifyPluginPackages(inputs, []))
  for (const name of [
    '@deepseek-ai/dsh-experimental-voice-input-bundle',
    '@deepseek-ai/dsh-experimental-inspector-profile',
    '@deepseek-ai/dsh-experimental-cot-translation-bundle',
    '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  ]) {
    const card = model.cards.find(candidate => candidate.name === name)!
    assert.equal(card.section, 'experimental')
    assert.equal(card.official, true)
  }
})

import { profileSelectsBundle } from '../support/optional-bundle-fixture.ts'

/** Pass-through mutation counter over the REAL plugin-manager service class
 *  (the prototype is shared by the restarted instance). Every call continues
 *  through the original unbound function on the real receiver. */
function countPluginMutations(service: unknown): { readonly counts: Record<'setBundleEnabled' | 'setPluginEnabled' | 'removeBundle', number>; restore(): void } {
  const proto = Object.getPrototypeOf(service) as Record<string, (...args: unknown[]) => unknown>
  const counts = { setBundleEnabled: 0, setPluginEnabled: 0, removeBundle: 0 }
  const originals = new Map<string, (...args: unknown[]) => unknown>()
  for (const name of Object.keys(counts) as Array<keyof typeof counts>) {
    const original = proto[name]
    originals.set(name, original)
    proto[name] = function (this: unknown, ...args: unknown[]) {
      counts[name] += 1
      return original.apply(this, args)
    }
  }
  return { counts, restore() { for (const [name, original] of originals) proto[name] = original } }
}

/**
 * The Release-added Experimental members' real frame: the four catalog entries
 * the current release adds beyond B02–B14 are painted through the SAME mounted
 * Plugin Manager. Their bounded TUI surface/Risk copy, their legal actions and
 * the Host platform refusal of the hidden CUA entry are read from the frame,
 * never from a local support guess. The profile manifests here are the
 * file's own seeded metadata: this case proves the mounted presentation and
 * actions, not that the published packages were loaded (S5-PR1 and the
 * lifecycle/Forge cases own that).
 */
const RELEASE_FRAME_NAMES = [
  '@deepseek-ai/dsh-personalized-recommendations',
  '@deepseek-ai/dsh-experimental-liveshare',
  '@deepseek-ai/dsh-experimental-forge-bundle',
  '@deepseek-ai/dsh-cua-bundle',
] as const

const RELEASE_FRAME_HINTS: Readonly<Record<typeof RELEASE_FRAME_NAMES[number], RegExp>> = {
  '@deepseek-ai/dsh-personalized-recommendations': /no native Action Card interaction/u,
  '@deepseek-ai/dsh-experimental-liveshare': /no native share controller/u,
  '@deepseek-ai/dsh-experimental-forge-bundle': /no native Forge panel/u,
  '@deepseek-ai/dsh-cua-bundle': /darwin-only platform/u,
}

const RELEASE_FRAME_RISK_HINTS: Readonly<Record<typeof RELEASE_FRAME_NAMES[number], RegExp>> = {
  '@deepseek-ai/dsh-personalized-recommendations': /Risk\s+Web recommendations are not TUI cards/u,
  '@deepseek-ai/dsh-experimental-liveshare': /Risk\s+Relay, owner identity\/credentials/u,
  '@deepseek-ai/dsh-experimental-forge-bundle': /Risk\s+Requires a Git repository/u,
  '@deepseek-ai/dsh-cua-bundle': /Risk\s+darwin-only platform/u,
}

const CUA_BUNDLE = '@deepseek-ai/dsh-cua-bundle'

test('the release Experimental members paint their real TUI surface and platform admission', { timeout: 120_000 }, async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('s4-d3-release-frame-')
  const profileContext = seedProfile(workRoot)
  const ctx = new Context()
  life.defer(() => disposeContext(ctx))
  ctx.provide('profileContext', profileContext as never)
  await ctx.plugin(Loader)
  await ctx.plugin(PluginManager, {})
  const service = ctx.get('pluginManager') as unknown as {
    listBundles(): Promise<unknown>
    listPlugins(): Promise<unknown>
    registries(): Promise<unknown>
    listVersionExemptions(): Promise<unknown>
    inspect(spec: string, registry?: string | null, signal?: AbortSignal): Promise<unknown>
    setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
    setPluginEnabled(id: string, enabled: boolean): Promise<unknown>
    removeBundle(name: string): Promise<unknown>
    startInstall(request: unknown): Promise<unknown>
    waitForInstall(requestId: string): Promise<unknown>
    cancelInstall(requestId: string): Promise<unknown>
    listVersions(name: string, signal?: AbortSignal): Promise<unknown>
    updateBundle(name: string, version: string, registry: string | null, requestId: string): Promise<unknown>
  }
  const port: PluginManagerPort = {
    snapshot: async () => detachPluginManagerSnapshot({
      bundles: await service.listBundles() as BundleInfo[],
      plugins: await service.listPlugins() as never,
      registries: await service.registries() as never,
      exemptions: await service.listVersionExemptions() as never,
    }),
    inspect: async (spec, registry, signal) => await service.inspect(spec, registry, signal) as never,
    setBundleEnabled: async (name, enabled) => await service.setBundleEnabled(name, enabled) as never,
    setPluginEnabled: async (id, enabled) => await service.setPluginEnabled(id, enabled) as never,
    removeBundle: async (name) => await service.removeBundle(name) as never,
    startInstall: async (request) => await service.startInstall(request) as never,
    waitForInstall: async (requestId) => await service.waitForInstall(requestId) as never,
    cancelInstall: async (requestId) => await service.cancelInstall(requestId) as never,
    subscribeInstall: () => () => {},
    listVersions: async (name, signal) => await service.listVersions(name, signal) as never,
    updateBundle: async (name, version, registry, requestId) => await service.updateBundle(name, version, registry, requestId) as never,
    subscribeUpdate: () => () => {},
    subscribeInvalidation: () => () => {},
  }
  const mutations = countPluginMutations(service)
  t.onTestFinished(mutations.restore)

  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  const controller = new PluginManagerController(port, {
    requestRender: () => app.requestRender(),
    notify: () => {},
    isOpen: () => true,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
  })
  const panel = new PluginManagerWorkspacePanel(controller, {
    requestRender: () => app.requestRender(),
    onCopy: () => {},
    onYieldNavigation: () => {},
  }, { onDispose: () => {} })
  const settings = app.openSettingsWorkspace(
    { readSnapshot: () => ({ configReadiness: 'ready', rows: [], capturedAt: Date.now() }) },
    {
      aboutVersionFacts: { tui: 'test-bundle', dsh: undefined },
      initialCategory: 'plugins',
      onOpenPlugins: () => {
        controller.open()
        return panel
      },
    },
  )
  life.defer(() => { try { settings.close() } catch {} try { app.dispose() } catch {} controller.dispose() })
  const rawDetail = (): string => {
    const split = panel.contentLayout()
    const lines = vt.getViewport().map(line => plain([line]))
    if (!split.dual) return lines.join('\n')
    const start = split.leftWidth + 2
    return lines.map(line => line.slice(start)).join('\n')
  }
  const detailFrame = (): string => rawDetail().replace(/\s+/gu, ' ')
  const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 60_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise<void>(resolve => setTimeout(resolve, 10))
      await vt.waitForRender()
    }
    throw new Error(`timed out waiting for ${label}: ${plain(vt.getViewport())}`)
  }
  await vt.waitForRender()
  await waitFor(() => controller.model().cards.length === OPTIONAL_BUNDLES.length + ON_DEMAND.length,
    'the real Host catalog read')
  await waitFor(() => {
    const frame = plain(vt.getViewport())
    return frame.includes('Experimental') && !frame.includes('Loading plugins…')
  }, 'the first painted Plugin Manager catalog')

  // An UNSUPPORTED Host hides the CUA entry by default; the initial painted list
  // advertises explicit search and paging never paints the hidden card. A
  // supported (macOS) Host lists its shipped CUA bundle and therefore has no
  // hidden-official hint to advertise.
  if (process.platform !== 'darwin') {
    const firstPage = plain(vt.getViewport())
    assert.match(firstPage, /searches hidden official/u, 'the initial list advertises explicit search')
    let defaultList = firstPage
    for (let page = 0; page < 12; page += 1) {
      const before = plain(vt.getViewport())
      vt.sendInput('\x1b[6~')
      await vt.waitForRender()
      const after = plain(vt.getViewport())
      if (after === before) break
      defaultList += `\n${after}`
    }
    assert.doesNotMatch(defaultList, /dsh-cua-bundle/u, 'the Host-hidden CUA entry is absent from the default list')
  }

  for (const name of RELEASE_FRAME_NAMES) {
    // Exact-name search from the page's own search seat.
    vt.sendInput('/')
    vt.sendInput('\x1b')
    vt.sendInput('/')
    for (const character of name) vt.sendInput(character)
    vt.sendInput('\r')
    await vt.waitForRender()
    assert.equal(panel.selectedCardValue(), `bundle:${name}`, `the explicit search reveals ${name}`)
    vt.sendInput('\r')
    await waitFor(() => plain(vt.getViewport()).includes('Official DSH catalog entry'), `the ${name} Detail`)
    // The CURRENT painted Detail column (never the search box or the
    // controller model) must carry the exact identity. Whitespace is removed
    // because the narrow detail column wraps the package name across lines.
    await waitFor(() => rawDetail().replace(/\s+/gu, '').includes(name),
      `the painted Detail carries the exact ${name} identity`)
    let painted = detailFrame()
    for (let page = 0; page < 20 && !/TUI surface/u.test(painted); page += 1) {
      vt.sendInput('\x1b[6~')
      await vt.waitForRender()
      painted += `\n${detailFrame()}`
    }
    assert.match(painted, /TUI surface/u, `${name} paints its bounded TUI surface:\n${painted}`)
    // The ordinary Detail places the bounded surface/risk facts right after
    // Status, so the reachability target is the Risk fact itself; the limit
    // hint lives in the same surface paragraph and is asserted below.
    for (let page = 0; page < 20 && !RELEASE_FRAME_RISK_HINTS[name].test(painted); page += 1) {
      vt.sendInput('\x1b[6~')
      await vt.waitForRender()
      painted += `\n${detailFrame()}`
    }
    assert.match(painted, RELEASE_FRAME_HINTS[name], `${name} paints its exact limit:\n${painted}`)
    assert.match(painted, RELEASE_FRAME_RISK_HINTS[name], `${name} paints its exact Risk warning:\n${painted}`)
    const riskCard = controller.model().cards.find(card => card.name === name)
    assert.ok(riskCard !== undefined, `${name} remains in the real Host-derived model`)
    const riskFact = buildPluginDetailView(riskCard!).groups.flatMap(group => group.facts)
      .find(fact => fact.label === 'Risk')
    assert.ok(riskFact !== undefined, `${name} has a bounded Risk fact`)
    assert.equal(riskFact!.tone, 'warning', `${name} risk uses the warning tone`)
    assert.match(painted, /\[experimental\]/u, `${name} is painted in the Experimental section`)
    // The action block sits below the bounded facts; page until the frame
    // really paints the primary action this card offers.
    for (let page = 0; page < 40 && !/> (?:Enable|Install)…/u.test(painted); page += 1) {
      vt.sendInput('\x1b[6~')
      await vt.waitForRender()
      painted += `\n${detailFrame()}`
    }

    if (name === CUA_BUNDLE) {
      // rc.2 moved CUA from the on-demand catalog to the shipped Optional
      // roster: it has no Install route. On a supported Host its shipped
      // Enable is offered; on an unsupported Host the Enable action is painted
      // disabled with the exact Host platform refusal.
      if (process.platform === 'darwin') {
        assert.match(painted, /> Enable…/u, `${name} offers Enable on its supported Host`)
        assert.doesNotMatch(painted, /Remove…/u, `${name} is shipped, so no Remove action exists`)
      } else {
        assert.match(painted, /> Enable… — unsupported-platform/u,
          `${name} paints the Host platform refusal on its disabled Enable action:\n${painted}`)
        assert.match(painted, /This bundle cannot be enabled on the DSH Host platform/u)
        // The disabled action is readable but inert: invoking it only explains
        // the refusal and writes neither the profile nor a Host mutation.
        const before = { ...mutations.counts }
        vt.sendInput('\r')
        await vt.waitForRender()
        await waitFor(() => /cannot be enabled on the DSH Host platform/u.test(plain(vt.getViewport())),
          'the disabled Enable explanation')
        assert.deepEqual(mutations.counts, before, 'the refused Enable dispatches no Host mutation')
      }
    } else {
      assert.match(painted, /> Enable…/u, `${name} offers the official Enable action for its shipped installation`)
      assert.doesNotMatch(painted, /Remove…/u, `${name} is shipped, so the TUI offers no Remove action`)
      assert.doesNotMatch(painted, /Create…|Not now|Share…|Open PR/u,
        `${name} paints no phantom Web/Relay/Forge action:\n${painted}`)
    }
    vt.sendInput('\x1b') // leave Details
    await vt.waitForRender()
  }
  // Supplemental model-level control (NOT mounted-frame evidence): ONE
  // representative same-name official:false package. The Host fact keeps it
  // Third-party, so it inherits neither the Experimental identity nor the new
  // release support copy; the mounted negative remains the existing
  // plugin-manager-classify.vitest.ts same-name case.
  const impostorName = '@deepseek-ai/dsh-experimental-forge-bundle'
  const impostorSnapshot = detachPluginManagerSnapshot({
    bundles: [{
      name: impostorName,
      official: false,
      availability: 'profile',
      enabled: true,
      installed: true,
      removable: true,
      rows: [],
      overrides: [],
    }] as never,
    plugins: [],
    registries: { registry: null, fallbackRegistries: [], resolved: null },
    exemptions: { exemptions: {}, warnings: [] },
  })
  const impostorModel = buildPluginManagerModel(
    impostorSnapshot,
    classifyPluginPackages([{
      key: bundleValue(impostorName),
      bundleName: impostorName,
      entryIds: [],
      official: false,
      availability: 'profile',
      installed: true,
    }], []),
  )
  const impostor = impostorModel.cards.find(card => card.name === impostorName)!
  assert.equal(impostor.section, 'third-party', 'an official:false same-name package stays Third-party')
  assert.equal(impostor.experimental, false)
  assert.equal(buildPluginDetailView(impostor).groups.flatMap(group => group.facts)
    .some(fact => fact.label === 'TUI surface'), false, 'the forged identity inherits no release support copy')

  // The presentation case never wrote the profile or dispatched a Host mutation.
  assert.deepEqual(mutations.counts, {
    setBundleEnabled: 0,
    setPluginEnabled: 0,
    removeBundle: 0,
  }, 'the frame case performed ZERO Host writes')
  for (const name of RELEASE_FRAME_NAMES) {
    assert.equal(profileSelectsBundle(String(profileContext['dir']), name), false, `${name} was never selected by this frame case`)
  }
})
