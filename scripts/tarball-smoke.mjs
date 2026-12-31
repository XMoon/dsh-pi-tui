#!/usr/bin/env node
/**
 * @xmoon76/dsh-pi-tui/scripts/tarball-smoke — verify a packed
 * `@xmoon76/dsh-pi-tui` tarball end to end, so a fresh checkout can never
 * publish a broken or leaky artifact:
 *
 *   1. structure — every `exports` file exists, cordis.patch.yml is
 *      included, no duplicated official preset root is shipped, and
 *      nothing else leaks in (no test fixtures,
 *      no backups, no nested tarballs, no absolute paths);
 *   2. content — no workspace absolute paths anywhere, and the bundle does
 *      NOT import `@xmoon76/pi-tui` externally (it is bundled);
 *   3. parse — every `.mjs` passes `node --check`; every `.d.mts` parses via
 *      the TypeScript compiler when available;
 *   4. install — the tarball installs with the exact declared DSH Host
 *      (`npm install --omit=dev` in a fresh temp project OUTSIDE this
 *      checkout and with no ancestor `node_modules`, so neither a positive
 *      import nor the self-contained check can borrow this workspace's
 *      dependency tree), public `exports` entries import, and
 *      `@xmoon76/pi-tui` is NOT resolvable from the installed package.
 *
 * Usage: node scripts/tarball-smoke.mjs [path-to-tgz]
 *   [--dsh-distribution path]
 * The tarball path defaults to the newest `xmoon76-dsh-pi-tui-*.tgz` in
 * the current directory (the `pnpm pack` / `npm pack` output location;
 * npm/pnpm strip the `@` scope from tarball filenames).
 *
 * `--dsh-distribution` (or DSH_SOURCE_DISTRIBUTION) selects the validated
 * local DSH source-pack adapter for a truly fresh pnpm install. Without it,
 * the existing npm registry install path is used.
 *
 * Env: TARBALL_SMOKE_SKIP_INSTALL=1 skips the install step (offline packed-artifact
 * structural checks) when no source distribution is supplied; it is rejected
 * for Source Mode so a fresh-install check cannot be bypassed. TARBALL_SMOKE_KEEP=1
 * keeps the temp dirs for inspection.
 * @module tarball-smoke
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'

import {
  assertSourceResolution,
  isDshPackage,
  loadDshDistribution,
  npmDshVersion,
  prepareDshInstall,
  restoreDshInstall,
  sourceInstallPackages,
} from './lib/dsh-distribution.mjs'
import { currentDshWindow } from './lib/dsh-compat.mjs'
import { pnpmExecutable } from './lib/process.mjs'
import { prepareNpmInstallCache } from './lib/test-install-cache.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
/** The dsh-pi-tui package root (the workspace checkout). */
const PACKAGE_ROOT = join(SCRIPT_DIR, '..')

/** The packed Native Client schedule typecheck consumer block, shared by both probes. */
const NATIVE_SCHEDULE_CONSUMER_LINES = [
  'async function scheduleOperations(client: NativeClient, signal: AbortSignal) {',
  '  const limits: NativeCancellableReadResult<NativeScheduleDeliveryLimits> = await client.readScheduleDeliveryLimits({ signal })',
  '  const catalog: NativeCancellableReadResult<readonly NativeScheduleCatalogEntry[]> = await client.scheduleCatalog({ signal })',
  '  const list: NativeCancellableReadResult<NativeScheduleListResult> = await client.listSchedules({ active: true, limit: 10, offset: 0, signal })',
  '  const view: NativeCancellableReadResult<NativeScheduleCatalogEntry> = await client.readSchedule("schedule-1", { signal })',
  '  const history: NativeCancellableReadResult<NativeScheduleHistoryPage> = await client.readScheduleHistory("schedule-1", { limit: 10, before: "message-1", signal })',
  '  const timing: NativeScheduleTiming = { kind: "weekly", weekly: { time: "09:00:00", time_zone: "UTC", weekdays: [1, 3] } }',
  '  const createInput: NativeScheduleCreateInput = { title: "Reminder", prompt: "Ping", timing, target: { kind: "new_once", create: { cwd: "/host/workspace" } }, signal }',
  '  const created: NativeScheduleCreateResult = await client.createSchedule(createInput)',
  '  const editInput: NativeScheduleEditInput = { patch: { title: "Renamed", active: false }, expectedUpdatedAt: null, signal }',
  '  const edited: NativeScheduleEditResult = await client.editSchedule("schedule-1", editInput)',
  '  const ran: NativeScheduleRunResult = await client.runSchedule("schedule-1", { signal })',
  '  if (ran.kind === "accepted") {',
  '    const receipt: NativeScheduleDeliveryReceipt | undefined = ran.value.lastDelivery',
  '    const records: readonly NativeScheduleDeliveryRecord[] = history.kind === "ok" ? history.value.records : []',
  '    const retention: NativeScheduleDeliveryRetentionBounds = history.kind === "ok" ? history.value.retention : { days: 1, records: 1 }',
  '    const record: NativeScheduleRecord = ran.value',
  '    return [record.id, receipt?.messageId, records.length, retention.days, ran.value.involvedSessionIds.length] as const',
  '  }',
  '  return [limits.kind, catalog.kind, list.kind, view.kind, created.kind, edited.kind, ran.kind] as const',
  '}',
  'type ScheduleAcceptedValue = Extract<NativeScheduleRunResult, { readonly kind: "accepted" }>["value"]',
  'const scheduleAcceptedValue: ScheduleAcceptedValue | undefined = undefined',
  'type ScheduleCommittedValue = Extract<NativeScheduleCreateResult, { readonly kind: "committed" }>["value"]',
  'const scheduleCommittedValue: ScheduleCommittedValue | undefined = undefined',
  'type ScheduleDtoAliases = [NativeScheduleAtInput, NativeScheduleCronInput, NativeScheduleDailyInput, NativeScheduleHistoryInput, NativeScheduleListInput, NativeScheduleLocalAtInput, NativeSchedulePatch, NativeScheduleSessionCreateSpec, NativeScheduleTarget, NativeScheduleTargetRequest, NativeScheduleWeeklyInput, NativeScheduleDeliveryLimits]',
  'const scheduleDtoAliases: ScheduleDtoAliases | undefined = undefined',
  'type ScheduleNoDeleteOrWatch = Extract<"deleteSchedule" | "deleteInactiveSchedules" | "watchSchedules" | "onScheduleChanged", keyof NativeClient> extends never ? true : false',
  'const scheduleNoDeleteOrWatch: ScheduleNoDeleteOrWatch = true',
  'void scheduleOperations',
  'void scheduleAcceptedValue',
  'void scheduleCommittedValue',
  'void scheduleDtoAliases',
  'void scheduleNoDeleteOrWatch',
].join('\n')

/** The packed Native Client live-query typecheck consumer block, shared by both probes. */
const NATIVE_INTERACTIONS_CONSUMER_LINES = [
  'async function liveInteractions(session: NativeSession, ref: NativeInteractionRef, signal: AbortSignal) {',
  '  const snapshot: NativeCancellableReadResult<NativeObservedInteractionsSnapshot> = await session.readPendingInteractions({ waitMs: 10, signal })',
  '  if (snapshot.kind === "ok") {',
  '    const observed: NativeObservedInteractionsSnapshot = snapshot.value',
  '    const completeness: "observed-only" = observed.completeness',
  '    const interactions: readonly NativeObservedInteraction[] = observed.interactions',
  '    const first: NativeObservedInteraction | undefined = interactions[0]',
  '    if (first !== undefined) {',
  '      if (first.ref.kind === "question") {',
  '        const question = first as NativeObservedQuestion',
  '        const questions: readonly NativeQuestionItem[] = question.questions',
  '        const timed: boolean | undefined = question.timed',
  '        return [completeness, questions.length, timed, question.ref.kind] as const',
  '      }',
  '      const approval = first as NativeObservedApproval',
  '      const toolName: string = approval.toolName',
  '      const reason: string | undefined = approval.reason',
  '      return [completeness, toolName, reason] as const',
  '    }',
  '  }',
  '  const answered: NativeInteractionRespondResult = await session.answerQuestion(ref, { answers: [{ id: "q-1", selected: ["Proceed"] }] }, { signal })',
  '  const allowed: NativeInteractionRespondResult = await session.respondApproval(ref, "allowed-once", { signal })',
  '  const rejected: NativeInteractionRespondResult = await session.respondApproval(ref, "rejected")',
  '  if (answered.kind === "acknowledged-unconfirmed") return [answered.eventId, allowed.kind, rejected.kind] as const',
  '  if (answered.kind === "not-observed" || answered.kind === "revoked") return [answered.code, answered.message, allowed.kind, rejected.kind] as const',
  '  return [answered.kind, allowed.kind, rejected.kind] as const',
  '}',
  'async function attachLiveQuery() {',
  '  const client = await attachNativeClient({ dshAnchor: "/dsh/package.json", profile: "pi-tui", interactionMode: "live-query" })',
  '  return client',
  '}',
  'type LiveInteractionRefHasNoPrivateKeys = Extract<"clientId" | "cookie" | "agent" | "agentId", keyof NativeInteractionRef> extends never ? true : false',
  'const liveInteractionRefHasNoPrivateKeys: LiveInteractionRefHasNoPrivateKeys = true',
  'type LiveApprovalDecisionOnly = [NativeLiveApprovalDecision] extends ["allowed-once" | "rejected"] ? (["allowed-once" | "rejected"] extends [NativeLiveApprovalDecision] ? true : false) : false',
  'const liveApprovalDecisionOnly: LiveApprovalDecisionOnly = true',
  'type LiveRespondHasNoWinner = Extract<NativeInteractionRespondResult, { readonly kind: "accepted" | "won" }> extends never ? true : false',
  'const liveRespondHasNoWinner: LiveRespondHasNoWinner = true',
  'type LiveSnapshotObservedOnly = NativeObservedInteractionsSnapshot["completeness"] extends "observed-only" ? true : false',
  'const liveSnapshotObservedOnly: LiveSnapshotObservedOnly = true',
  'void liveInteractions',
  'void attachLiveQuery',
  'void liveInteractionRefHasNoPrivateKeys',
  'void liveApprovalDecisionOnly',
  'void liveRespondHasNoWinner',
  'void liveSnapshotObservedOnly',
  'void (undefined as unknown as NativeReadPendingInteractionsOptions)',
  'void (undefined as unknown as NativeRespondInteractionOptions)',
  'void (undefined as unknown as NativeObservedQuestion)',
  'void (undefined as unknown as NativeObservedApproval)',
].join('\n')

/**
 * The exact pinned Darwin prebuilds (upstream earendil-works/pi v1.5.0 @
 * f9a26365), identified by their Git blob IDs. The values are deliberately
 * repeated instead of imported from the copier: the pack verifier must fail
 * if the build step ever copies a different file.
 */
const DARWIN_PREBUILDS = [
  { arch: 'arm64', size: 52_024, gitBlob: '3294b6bffd36eaab70d61134e9955992f31f9a8f' },
  { arch: 'x64', size: 22_784, gitBlob: '014383575508654d9f898ee25631b88db8d9740c' },
]

function darwinPrebuildPath(arch) {
  return `dist/native/darwin/prebuilds/darwin-${arch}/darwin-platform.node`
}

function gitBlobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

const failures = []
const checks = []

/** Record a passing check or a hard failure (failures exit non-zero at the end). */
function check(name, ok, detail = '') {
  checks.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}`)
  if (!ok) failures.push(`${name}${detail === '' ? '' : `: ${detail}`}`)
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
}

/** Resolve the tarball: explicit arg, else the newest matching tgz in the
 * current directory or its parent (pnpm workspace packs may land either
 * place depending on how the lifecycle was invoked). */
function resolveTarball(explicit) {
  if (explicit !== undefined) {
    // Absolutize BEFORE any subprocess uses it: `npm install` below runs
    // with cwd=probeDir, so a caller-relative path (e.g. the CI artifact
    // download `tarball/xmoon76-*.tgz`) would resolve against the temp
    // probe and fail with ENOENT.
    const absolute = resolve(explicit)
    if (!existsSync(absolute)) throw new Error(`tarball not found: ${explicit}`)
    return absolute
  }
  // npm/pnpm strip the `@` scope from tarball filenames, so the glob is
  // `xmoon76-dsh-pi-tui-*.tgz` even though the package is @xmoon76/dsh-pi-tui.
  const candidates = [process.cwd(), join(process.cwd(), '..')]
    .flatMap(dir => {
      try {
        return readdirSync(dir).map(name => join(dir, name))
      } catch {
        return []
      }
    })
    .filter(path => /xmoon76-dsh-pi-tui-.*\.tgz$/.test(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  if (candidates.length === 0) throw new Error(`no xmoon76-dsh-pi-tui-*.tgz in the current directory (${process.cwd()}) or its parent (${join(process.cwd(), '..')}); pass the tarball path`)
  return candidates[0]
}

/** Extract an npm tarball; returns the `package/` directory. */
function extract(tarball, workDir) {
  const result = run('tar', ['-xzf', tarball, '-C', workDir])
  if (result.status !== 0) throw new Error(`tar extraction failed: ${result.stderr}`)
  const extracted = join(workDir, 'package')
  if (!existsSync(extracted)) throw new Error('tarball has no package/ root (not an npm tarball?)')
  return extracted
}

/** Walk a directory tree, returning relative file paths. */
function walkFiles(root) {
  const out = []
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(join(dir, entry.name), rel)
      else out.push(rel)
    }
  }
  walk(root, '')
  return out
}

/** Load the TypeScript compiler for parse-only validation, when available. */
function loadTypescript() {
  try {
    return createRequire(join(PACKAGE_ROOT, 'package.json'))('typescript')
  } catch {
    return undefined
  }
}

/** Parse-only check of a .d.mts file: no resolution, syntax errors only. */
function dtsParses(ts, file) {
  const text = readFileSync(file, 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  return source.parseDiagnostics.length === 0
    ? { ok: true }
    : { ok: false, detail: source.parseDiagnostics[0].messageText }
}

function parseCli() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'dsh-distribution': { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  })
  if (positionals.length > 1) throw new Error('usage: node scripts/tarball-smoke.mjs [candidate.tgz] [--dsh-distribution path]')
  return {
    tarball: positionals[0],
    dshDistribution: values['dsh-distribution'] ?? process.env.DSH_SOURCE_DISTRIBUTION,
  }
}

/** Build a clean probe package that exposes every candidate DSH edge to the
 * shared source-install planner without borrowing the TUI workspace metadata. */
function sourceProbePackage(tarball, candidate) {
  const peerDependencies = { ...candidate.peerDependencies }
  for (const section of ['dependencies', 'optionalDependencies']) {
    for (const [name, range] of Object.entries(candidate[section] ?? {})) {
      if (isDshPackage(name) && peerDependencies[name] === undefined) peerDependencies[name] = range
    }
  }
  return {
    name: 'tarball-smoke-source-probe',
    private: true,
    dependencies: { [candidate.name]: `file:${tarball}` },
    peerDependencies,
    ...(candidate.peerDependenciesMeta === undefined ? {} : { peerDependenciesMeta: candidate.peerDependenciesMeta }),
  }
}

function sourceInstallEnvironment() {
  return {
    ...process.env,
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false',
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
    npm_config_minimum_release_age: '0',
    pnpm_config_minimum_release_age: '0',
  }
}

function resultDetail(result) {
  const lines = [result?.stderr, result?.stdout, result?.error?.message]
    .filter(value => typeof value === 'string' && value.length > 0)
    .join('\n')
    .split(/\r?\n/u)
  return (lines.length <= 120
    ? lines
    : [...lines.slice(0, 80), '[... output truncated ...]', ...lines.slice(-40)])
    .join('\n')
}

function runSourceInstall(tarball, candidate, distribution, probeDir) {
  mkdirSync(probeDir)
  const probePackage = sourceProbePackage(tarball, candidate)
  const packagePath = join(probeDir, 'package.json')
  writeFileSync(packagePath, `${JSON.stringify(probePackage, null, 2)}\n`)
  const required = sourceInstallPackages(distribution, probePackage)
  const prepared = prepareDshInstall(distribution, probeDir, {
    materializeSourceDependencies: true,
    stripPackageManager: true,
  })
  let install
  try {
    install = run(pnpmExecutable(), [
      ...prepared.installArgs,
      '--ignore-scripts',
      '--config.minimum-release-age=0',
      '--reporter=append-only',
    ], {
      cwd: probeDir,
      env: sourceInstallEnvironment(),
      timeout: 10 * 60_000,
    })
  } finally {
    restoreDshInstall(prepared)
  }
  check('source distribution fresh install (pnpm)', install.status === 0,
    install.status === 0 ? '' : resultDetail(install))
  if (install.status !== 0) return { probePackage, required, installed: false }

  try {
    assertSourceResolution(probeDir, distribution, required)
    check('all reachable DSH packages resolve from local tarballs', true)
  } catch (error) {
    check('all reachable DSH packages resolve from local tarballs', false,
      error instanceof Error ? error.message : String(error))
  }
  return { probePackage, required, installed: true }
}

/** `dir` is `root` itself or lives below it (both must be real paths).
 *
 * A child whose NAME starts with two dots (`/repo/..cache`) produces the
 * relative path `..cache`, which is still INSIDE. Only the parent itself
 * (`..`) or a real parent traversal (`../...`) is outside. */
export function isInside(dir, root) {
  const rel = relative(root, dir)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

/** The nearest directory at or above `dir` that holds a `node_modules`
 * entry: Node resolves a bare specifier from `dir` by walking up to it. */
function nearestAncestorNodeModules(dir) {
  let current = dir
  while (true) {
    if (existsSync(join(current, 'node_modules'))) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/** The root the probe work dir is created under.
 *
 * The probe runs `npm install` and then resolves bare specifiers from it, and
 * Node walks EVERY ancestor `node_modules`. A `TMPDIR` inside this checkout
 * would therefore let the probe see the workspace links: the self-contained
 * check would pass through pollution instead of proving the tarball, and a
 * positive import could borrow a dependency the published package never
 * declared. Use the first candidate outside the checkout with no ancestor
 * `node_modules`; when none exists the run is an infrastructure failure,
 * never a candidate failure. */
function isolatedTempRoot(checkoutRoot) {
  const systemTemp = process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'Temp')
    : '/tmp'
  const rejected = []
  for (const candidate of new Set([tmpdir(), systemTemp])) {
    let real
    try {
      real = realpathSync(candidate)
    } catch (error) {
      rejected.push(`${candidate} (unavailable: ${error.code ?? error.message})`)
      continue
    }
    if (isInside(real, checkoutRoot)) {
      rejected.push(`${candidate} (inside the checkout)`)
      continue
    }
    const polluted = nearestAncestorNodeModules(real)
    if (polluted !== undefined) {
      rejected.push(`${candidate} (ancestor node_modules: ${polluted})`)
      continue
    }
    return real
  }
  throw new Error(`TARBALL_SMOKE_INFRA_FAILURE: no isolated temp root for the probe; tried ${rejected.join(', ')}. A work dir below this checkout's node_modules would make the self-contained check meaningless`)
}

function main() {
  const cli = parseCli()
  const tarball = resolveTarball(cli.tarball)
  const keep = process.env.TARBALL_SMOKE_KEEP === '1'
  const skipInstall = process.env.TARBALL_SMOKE_SKIP_INSTALL === '1'
  const checkoutRoot = realpathSync(PACKAGE_ROOT)
  const workDir = mkdtempSync(join(isolatedTempRoot(checkoutRoot), 'tarball-smoke-'))
  const probeDir = join(workDir, 'probe')
  try {
    const realWorkDir = realpathSync(workDir)
    const polluted = nearestAncestorNodeModules(realWorkDir)
    if (isInside(realWorkDir, checkoutRoot) || polluted !== undefined) {
      throw new Error(`TARBALL_SMOKE_INFRA_FAILURE: probe work dir ${realWorkDir} is not isolated from this checkout${polluted === undefined ? '' : ` (ancestor node_modules: ${polluted})`}; the self-contained check could pass through workspace pollution`)
    }
    check('tarball exists', existsSync(tarball), basename(tarball))
    const extracted = extract(tarball, workDir)
    const pkg = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8'))
    check('package name', pkg.name === '@xmoon76/dsh-pi-tui', pkg.name)
    check('published package is not private', pkg.private !== true, `private=${String(pkg.private)}`)
    // The runtime contract must survive packing: DSH reads an own `engines.dsh`
    // range in preference to the DSH peer ranges, so a manifest that only has
    // the field in the working tree would ship a different floor than the one
    // the build and the matrix gate verified.
    const expectedDshEngine = currentDshWindow()
    check('published manifest restates the matrix window as engines.dsh',
      pkg.engines?.dsh === expectedDshEngine, `engines.dsh=${String(pkg.engines?.dsh)}`)
    const storeClosure = ['@deepseek-ai/dsh-client-store', 'zustand', 'immer']
    check('published manifest does not declare the Store closure as runtime dependencies',
      storeClosure.every(name => pkg.dependencies?.[name] === undefined)
        && pkg.peerDependencies?.['@deepseek-ai/dsh-client-store'] === undefined,
      `dependencies=${JSON.stringify(Object.fromEntries(storeClosure.map(name => [name, pkg.dependencies?.[name]])))}`
        + ` storePeer=${String(pkg.peerDependencies?.['@deepseek-ai/dsh-client-store'])}`)
    check('published manifest does not declare the bundled Timeline headless closure as a dependency or peer',
      pkg.dependencies?.['@deepseek-ai/dsh-timeline'] === undefined
        && pkg.peerDependencies?.['@deepseek-ai/dsh-timeline'] === undefined,
      `dependencies=${String(pkg.dependencies?.['@deepseek-ai/dsh-timeline'])}`
        + ` peer=${String(pkg.peerDependencies?.['@deepseek-ai/dsh-timeline'])}`)
    const sourceDistribution = cli.dshDistribution === undefined
      ? undefined
      : loadDshDistribution({ mode: 'source', manifest: cli.dshDistribution, packageJson: pkg })
    if (sourceDistribution !== undefined && skipInstall) {
      throw new Error('TARBALL_SMOKE_SKIP_INSTALL=1 cannot be combined with a DSH source distribution; source mode requires a fresh install')
    }

    // --- structure ---
    const files = walkFiles(extracted)
    const has = (path) => files.includes(path)
    check('exports entry dist/extension/advanced.mjs', has('dist/extension/advanced.mjs'))
    check('published bundle carries the internal Host/Client process entries',
      has('dist/local-client.mjs') && has('dist/local-host.mjs'),
      `local-client=${String(has('dist/local-client.mjs'))} local-host=${String(has('dist/local-host.mjs'))}`)
    check('published bundle carries the typed Native Client entry',
      has('dist/native-client.mjs') && has('dist/native-client.d.mts'))
    // The headless entry is intentionally self-contained: a clean consumer
    // can import and typecheck it without installing any DSH package.
    const nativeConsumer = join(workDir, 'native-client-consumer')
    const nativePackageLink = join(nativeConsumer, 'node_modules', '@xmoon76', 'dsh-pi-tui')
    mkdirSync(join(nativeConsumer, 'node_modules', '@xmoon76'), { recursive: true })
    symlinkSync(extracted, nativePackageLink, 'dir')
    writeFileSync(join(nativeConsumer, 'package.json'), '{"type":"module"}\n')
    writeFileSync(join(nativeConsumer, 'index.ts'), [
      "import { attachNativeClient, NATIVE_CLIENT_API_VERSION, type NativeCancellableReadResult, type NativeClient, type NativeClientStatus, type NativeCreateResult, type NativeFileBytes, type NativeFileDirectoryEntry, type NativeFileDirectoryListing, type NativeFileListInput, type NativeScheduleAtInput, type NativeScheduleCatalogEntry, type NativeScheduleCronInput, type NativeScheduleCreateInput, type NativeScheduleCreateResult, type NativeScheduleDailyInput, type NativeScheduleDeliveryLimits, type NativeScheduleDeliveryReceipt, type NativeScheduleDeliveryRecord, type NativeScheduleDeliveryRetentionBounds, type NativeScheduleEditInput, type NativeScheduleEditResult, type NativeScheduleHistoryInput, type NativeScheduleHistoryPage, type NativeScheduleListInput, type NativeScheduleListResult, type NativeScheduleLocalAtInput, type NativeSchedulePatch, type NativeScheduleRecord, type NativeScheduleRunResult, type NativeScheduleSessionCreateSpec, type NativeScheduleTarget, type NativeScheduleTargetRequest, type NativeScheduleTiming, type NativeScheduleWeeklyInput, type NativeForkResult, type NativeForkSessionOptions, type NativeForkSessionValue, type NativeJob, type NativeJobFollowFrame, type NativeSessionArchiveResult, type NativeStoredImage, type NativePromptResolutionResult, type NativeSession, type NativeSessionChange, type NativeSessionConfiguration, type NativeSessionInfo, type NativeSessionPolicyRead, type NativeSessionProjections, type NativeSessionSearchArchived, type NativeSessionSearchOptions, type NativeSessionSearchProgressState, type NativeSessionSearchResult, type NativeSessionSnapshot, type NativeSessionState, type NativeSessionView, type NativeSessionWaitResult, type NativeOpenResult, type NativeOpenSessionOptions, type NativeScopedMcpEntry, type NativeScopedMcpServer, type NativeSubagentAllowedModelRoute, type NativeSubagentModelSelection, type NativeSubagentModelSettings, type NativeSubagentModelSettingsExpected, type NativeMcpAuthorizationReason, type NativeMcpCloseResult, type NativeMcpProbeFailure, type NativeMcpProbeResult, type NativeMcpProbeSuccess, type NativeMcpRestartResult, type NativeMcpServerStatus, type NativeMcpServerView, type NativeInteractionMode, type NativeInteractionRef, type NativeInteractionRespondResult, type NativeLiveApprovalDecision, type NativeObservedApproval, type NativeObservedInteraction, type NativeObservedInteractionsSnapshot, type NativeObservedQuestion, type NativeQuestionItem, type NativeReadPendingInteractionsOptions, type NativeRespondInteractionOptions, type NativeWorkspaceEnvironment, type NativeWorkspaceEnvironmentCheckResult, type NativeWorkspaceEnvironmentResource, type NativeWorkspaceRoster, type NativeWorkspaceSummary } from '@xmoon76/dsh-pi-tui/native-client'",
                  'const version: 2 = NATIVE_CLIENT_API_VERSION',
          'async function scopedOpen(client: NativeClient, sessionId: string) {',
          '  const options: NativeOpenSessionOptions = { systemPromptAppend: "canary", mcpServers: [{ name: "s", command: "/bin/true", args: [], env: [] }] }',
          '  const result: NativeOpenResult = await client.openSession(sessionId, options)',
          '  return result.kind',
          '}',
          'async function plainOpen(client: NativeClient, sessionId: string) {',
          '  const result: NativeOpenResult = await client.openSession(sessionId)',
          '  return result.kind',
          '}',
      'declare const session: NativeSession',
      'declare const client: NativeClient',
      'async function readSkills() { return await session.skills() }',
      'async function resolvePrompt(client: NativeClient, sessionId: string, requestId: string, signal: AbortSignal): Promise<NativePromptResolutionResult> { return await client.resolvePrompt(sessionId, requestId, { maxMessages: 50, pageLimit: 4, signal }) }',
      'async function promptWithIdentity(session: NativeSession, marker: string) {',
      '  let observed: string | undefined',
      '  const result = await session.prompt({',
      '    content: [{ type: "text", text: marker }],',
      '    onRequestId: requestId => { observed = requestId },',
      '  })',
      '  if (result.kind === "accepted" || result.kind === "unknown") {',
      '    const required: string = result.requestId',
      '    return { required, same: observed === required }',
      '  }',
      '  const correlated: string | undefined = result.requestId',
      '  return { correlated }',
      '}',
      'async function commandOutcome(session: NativeSession, marker: string, bytes: Uint8Array, signal: AbortSignal) {',
      '  const result = await session.command({',
      '    line: `/files inspect ${marker}`,',
      '    attachments: [',
      '      { type: "image", mediaType: "image/png", bytes },',
      '      { type: "file", name: "native-command.txt", bytes },',
      '    ],',
      '    signal,',
      '  })',
      '  if (result.kind === "completed") {',
      '    const commandId: string = result.commandId',
      '    const kind: "success" | "error" = result.result.kind',
      '    return { commandId, kind }',
      '  }',
      '  if (result.kind === "not-matched") return { notMatched: true } as const',
      '  return { failure: result.code, kind: result.kind } as const',
      '}',
      'type CommandStringSignatureRetired = NativeSession["command"] extends (line: string) => Promise<unknown> ? false : true',
      'const commandStringSignatureRetired: CommandStringSignatureRetired = true',
      'type SessionResolvePromptRemoved = "resolvePrompt" extends keyof NativeSession ? false : true',
      'const sessionResolvePromptRemoved: SessionResolvePromptRemoved = true',
      'async function discoverWorkspaces() { const result = await client.listWorkspaces(); if (result.kind === "ok") { const roster: NativeWorkspaceRoster = result.value; const rows: readonly NativeWorkspaceSummary[] = roster.items; return rows.map(row => `${row.workspaceId}:${row.path}:${row.title}:${row.sessionIds.join(",")}:${roster.archivedSessionIds.length}:${roster.pinnedSessionIds.length}`) } return [] }',
      'async function create(workspaceId: string): Promise<NativeCreateResult> { return await client.createSession({ workspaceId }) }',
'async function forkSession(client: NativeClient, sourceSessionId: string, signal: AbortSignal) {',
'  const options: NativeForkSessionOptions = { atSeq: 0, signal }',
'  const result: NativeForkResult = await client.forkSession(sourceSessionId, options)',
'  if (result.kind === "committed") { const value: NativeForkSessionValue = result.value; return value.sessionId }',
'  if (result.kind === "published-with-error") { const workspaceId: string | undefined = result.workspaceId; return [result.sessionId, workspaceId, result.code, result.message] as const }',
'  return [result.kind, result.code] as const',
'}',
'async function listWorkspaceFiles(client: NativeClient, sessionId: string, signal: AbortSignal) {',
'  const input: NativeFileListInput = { path: "/host/workspace", signal }',
'  const result: NativeCancellableReadResult<NativeFileDirectoryListing> = await client.listFiles(sessionId, input)',
'  if (result.kind !== "ok") return [result.kind, result.code] as const',
'  const listing: NativeFileDirectoryListing = result.value',
'  const entries: readonly NativeFileDirectoryEntry[] = listing.entries',
'  const first: NativeFileDirectoryEntry | undefined = entries[0]',
'  const size: number | undefined = first?.size',
'  return [listing.path, listing.truncated, entries.length, size] as const',
'}',
      'async function manageMcpServers(client: NativeClient, name: string, signal: AbortSignal) {',
      '  const roster: NativeCancellableReadResult<readonly NativeMcpServerView[]> = await client.listMcpServers({ signal })',
      '  if (roster.kind === "ok") {',
      '    const rows: readonly NativeMcpServerView[] = roster.value',
      '    const first: NativeMcpServerView | undefined = rows[0]',
      '    if (first !== undefined) {',
      '      const status: NativeMcpServerStatus = first.status',
      '      const reason: NativeMcpAuthorizationReason | undefined = status.state === "waiting-authorization" ? status.reason : undefined',
      '      return [first.configured, status.state, reason] as const',
      '    }',
      '  }',
      '  const probe: NativeCancellableReadResult<NativeMcpProbeResult> = await client.probeMcpServer(name, { signal })',
      '  if (probe.kind === "ok") {',
      '    const value: NativeMcpProbeResult = probe.value',
      '    const closure: NativeMcpCloseResult = { closeConfirmed: value.closeConfirmed, cleanupError: value.cleanupError }',
      '    if (value.ok) {',
      '      const success: NativeMcpProbeSuccess = value',
      '      const tools: readonly string[] = success.toolNames',
      '      return [tools.length, success.truncated, success.durationMs, closure.closeConfirmed] as const',
      '    }',
      '    const failure: NativeMcpProbeFailure = value',
      '    const stage: "connect" | "list" = failure.stage',
      '    return [stage, failure.message, failure.durationMs] as const',
      '  }',
      '  const restart: NativeMcpRestartResult = await client.restartMcpServer(name, { signal })',
      '  return [restart.kind] as const',
      '}',
      'type McpViewNoAuthorization = "authorization" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoAuthorization: McpViewNoAuthorization = true',
      'type McpViewNoEnv = "env" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoEnv: McpViewNoEnv = true',
      'type McpViewNoHeaders = "headers" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoHeaders: McpViewNoHeaders = true',
      'type McpViewNoCommand = "command" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoCommand: McpViewNoCommand = true',
      'type McpViewNoUrl = "url" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoUrl: McpViewNoUrl = true',
      'type McpViewNoConfig = "config" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoConfig: McpViewNoConfig = true',
      'async function createInHostCwd(cwd: string): Promise<NativeCreateResult> { return await client.createSession({ cwd, agentPreset: "standard" }) }',
      'async function archiveSession(sessionId: string): Promise<NativeSessionArchiveResult | undefined> { const result = await client.setSessionArchived(sessionId, true); return result.kind === "committed" ? result.value : undefined }',
      'async function subagentSettings() {',
      '  const read = await client.readSubagentModelSettings()',
      '  if (read.kind !== "ok") return [read.kind] as const',
      '  const expected: NativeSubagentModelSettingsExpected = read.value.expected',
      '  const writable: boolean = read.value.writable',
      '  const revision: number = read.value.revision',
      '  const effective: NativeSubagentModelSelection = read.value.effective',
      '  const inherited: NativeSubagentModelSelection = read.value.inherited',
      '  const routes: readonly NativeSubagentAllowedModelRoute[] = effective.allowedModels',
      '  const write = await client.setSubagentModelSettings({ expected, enabled: effective.enabled, allowedModels: routes })',
      '  if (write.kind === "confirmed") { const fresh: NativeSubagentModelSettings = write.value; return [write.kind, fresh.revision] as const }',
      '  if (write.kind === "accepted-unverified" || write.kind === "unknown" || write.kind === "rejected") return [write.kind, write.code] as const',
      '  return [writable, revision, inherited.enabled, write.kind] as const',
      '}',
      'type NumericRevisionIsNotACapture = Parameters<NativeClient["setSubagentModelSettings"]>[0] extends { readonly expected: number } ? false : true',
      'const numericRevisionIsNotACapture: NumericRevisionIsNotACapture = true',
      'type ConfirmedCarriesSettings = Extract<Awaited<ReturnType<NativeClient["setSubagentModelSettings"]>>, { readonly kind: "confirmed" }> extends { readonly value: NativeSubagentModelSettings } ? true : false',
      'const confirmedCarriesSettings: ConfirmedCarriesSettings = true',
      'function publishedId(result: NativeCreateResult): string | undefined { return result.kind === "published-with-error" ? result.sessionId : undefined }',
      'async function catalogKinds() { const models = await client.modelCatalog(); const presets = await client.listPresets(); const permissions = await client.permissionCatalog(); return [models.kind, presets.kind, permissions.kind] as const }',
      'async function rootResources(client: NativeClient, sessionId: string, jobId: string, signal: AbortSignal) {',
      '  const file: NativeCancellableReadResult<NativeFileBytes> = await client.readFile(sessionId, { path: "/host/workspace/README.md", range: { offset: 0, length: 4 }, signal })',
      '  const image: NativeCancellableReadResult<NativeStoredImage> = await client.readAttachment(sessionId, { attachmentId: "attachment-1", mediaType: "image/png", bytes: 1, width: 1, height: 1 }, { signal })',
      '  const stop = await client.stopJob(sessionId, jobId)',
      '  if (stop.kind === "accepted") { const outcome: "requested" | "already-finished" = stop.value.outcome; return { outcome } }',
      '  const frames: string[] = []',
      '  for await (const result of client.followJob(sessionId, jobId, { from: 0, signal })) {',
      '    if (result.kind !== "ok") { frames.push(result.kind); continue }',
      '    const frame: NativeJobFollowFrame = result.value',
      '    if (frame.type === "opened") { const from: number = frame.from; const output: { readonly earliest: number; readonly total: number } = frame.job.output; frames.push(`opened:${from}:${output.earliest}:${output.total}`) }',
      '    else if (frame.type === "output") { const next: number = frame.next; frames.push(`output:${next}:${frame.lossy === true ? "lossy" : "exact"}`) }',
      '    else { const status: NativeJob["status"] = frame.job.status; frames.push(`status:${status}:${frame.job.output.total}`) }',
      '  }',
      '  const release = client.observeJobs(sessionId, result => { if (result.kind === "ok") { const rows: readonly NativeJob[] = result.value; void rows.length } })',
      '  release()',
      '  return { file, image, frames }',
      '}',
      'async function passiveReads(sessionId: string, signal: AbortSignal) {',
      '  const list = await client.listSessions({ signal })',
      '  const searchOptions: NativeSessionSearchOptions = { archived: "include", expanded: true, seen: ["session-a"], continuation: true, signal }',
      '  const archived: NativeSessionSearchArchived = searchOptions.archived ?? "include"',
      '  const search: NativeCancellableReadResult<NativeSessionSearchResult> = await client.searchSessions("literal query", searchOptions)',
      '  if (search.kind === "ok") { const flags: readonly [boolean, boolean, boolean] = [search.value.available, search.value.complete, search.value.hasMore]; const progress: NativeSessionSearchProgressState | undefined = search.value.progressState; void flags; void progress; void archived }',
      '  const info: NativeCancellableReadResult<NativeSessionInfo> = await client.readSessionInfo(sessionId, { signal })',
      '  const state: NativeCancellableReadResult<NativeSessionState> = await client.readSessionState(sessionId, { signal })',
      '  const wait: NativeCancellableReadResult<NativeSessionWaitResult> = await client.waitSession(sessionId, { signal, timeoutMs: 1000, afterSeq: 0, maxMessages: 1 })',
      '  const history = await client.readSession(sessionId, { maxMessages: 10, signal })',
      '  const configuration: NativeCancellableReadResult<NativeSessionConfiguration> = await client.readConfiguration(sessionId, { signal })',
      '  const policy: NativeCancellableReadResult<NativeSessionPolicyRead> = await client.readSessionPolicy(sessionId, { signal })',
      '  return [list, search, info, state, wait, history, configuration, policy] as const',
      '}',
      'async function workspaceEnvironmentAndQueue(session: NativeSession, signal: AbortSignal) {',
      '  const resources: readonly NativeWorkspaceEnvironmentResource[] = [{ kind: "dir", path: "/host/workspace" }, { kind: "dir", path: "/host/extra" }]',
      '  const updated = await client.updateWorkspaceEnvironment("env-1", resources)',
      '  if (updated.kind === "committed") { const environment: NativeWorkspaceEnvironment = updated.value; const firstPath: string | undefined = environment.resources[0]?.path; void firstPath }',
      '  const check: NativeCancellableReadResult<NativeWorkspaceEnvironmentCheckResult> = await client.checkWorkspaceEnvironmentResources(resources, { signal })',
      '  if (check.kind === "ok") { const unavailable: readonly NativeWorkspaceEnvironmentResource[] = check.value.unavailable; void unavailable.length }',
      '  const roster = await client.listWorkspaces()',
      '  if (roster.kind === "ok") { const row = roster.value.items[0]; if (row !== undefined) { const environmentId: string | undefined = row.environmentId; const additionalPaths: readonly string[] | undefined = row.additionalPaths; void environmentId; void additionalPaths } }',
      '  const resumed = await session.resumeQueue()',
      '  return [updated.kind, check.kind, resumed.kind] as const',
      '}',
      'function queueIsNullable(state: NativeSessionState): boolean { return state.queue === null || state.queue.length >= 0 }',
      'function waitOutput(value: NativeSessionWaitResult) { const reason: "idle" | "input-required" | "timeout" = value.reason; const truncated: boolean = value.output.truncated; return { reason, truncated, records: value.output.records.length } }',
      'function policyReady(value: NativeSessionPolicyRead): boolean { return value.kind === "ready" }',
      'function sessionChange(view: NativeSessionView): readonly string[] {',
      '  const change: NativeSessionChange = view.window.change',
      '  if (change.kind === "baseline" || change.kind === "state") return [change.kind, String(view.window.entries.length), String(view.window.revision)]',
      '  if (change.kind === "append") return [change.kind, String(change.entries.length)]',
      '  return [change.kind, change.attemptId, change.entry === undefined ? "no-entry" : change.entry.type]',
      '}',
      'function projectionFace(snapshot: NativeSessionSnapshot): readonly string[] {',
      '  const projections: NativeSessionProjections = snapshot.projections',
      '  if (projections.state === "current") return [projections.state, projections.title === undefined ? "no-title" : String(projections.title)]',
      '  if (projections.reason === "error") return [projections.state, projections.reason, projections.error.code]',
      '  return [projections.state, projections.reason]',
      '}',
      'function sessionAccess(status: NativeClientStatus): "current" | "expired" | "closed" { return status.sessionAccess }',
      'type NativeChangeKinds = NativeSessionChange["kind"]',
      'type ExpectedChangeKinds = "baseline" | "state" | "append" | "settle-assistant"',
      'type ChangeKindsMatch = [NativeChangeKinds] extends [ExpectedChangeKinds] ? ([ExpectedChangeKinds] extends [NativeChangeKinds] ? true : false) : false',
      'const changeKindsMatch: ChangeKindsMatch = true',
      'type RetiredSnapshotFields = Extract<"hasMore" | "loadingOlder" | "historyLoadStatus" | "promptError" | "promptAttempted", keyof NativeSessionSnapshot> extends never ? true : false',
      'const retiredSnapshotFields: RetiredSnapshotFields = true',
      'type RetiredViewField = "reconcileRequired" extends keyof NativeSessionView ? false : true',
      'const retiredViewField: RetiredViewField = true',
      'type RetiredStatusFields = Extract<"activeWrappers" | "liveSockets" | "interactionIdentityGaps", keyof NativeClientStatus> extends never ? true : false',
      'const retiredStatusFields: RetiredStatusFields = true',
      'type OwnedConfigurationRemoved = "configuration" extends keyof NativeSession ? false : true',
      'type AggregatePolicyRemoved = "policy" extends keyof NativeSessionConfiguration ? false : true',
      'type SessionOwnedResourcesRetired = Extract<"readFile" | "readAttachment" | "observeJobs", keyof NativeSession> extends never ? true : false',
      'const sessionOwnedResourcesRetired: SessionOwnedResourcesRetired = true',
      'const ownedConfigurationRemoved: OwnedConfigurationRemoved = true',
      'const aggregatePolicyRemoved: AggregatePolicyRemoved = true',
      'void workspaceEnvironmentAndQueue',
      'void passiveReads',
      'void queueIsNullable',
      'void waitOutput',
      'void policyReady',
      'void sessionChange',
      'void projectionFace',
      'void sessionAccess',
      'void changeKindsMatch',
      'void retiredSnapshotFields',
      'void retiredViewField',
      'void retiredStatusFields',
      'void ownedConfigurationRemoved',
      'void aggregatePolicyRemoved',
      'void attachNativeClient',
      'void version',
      'void readSkills',
      'void resolvePrompt',
      'void promptWithIdentity',
      'void commandOutcome',
      'void commandStringSignatureRetired',
      'void sessionResolvePromptRemoved',
      'void discoverWorkspaces',
      'void create',
      'void publishedId',
      'void catalogKinds',
      'void rootResources',
      'void manageMcpServers',
      'void mcpViewNoAuthorization',
      'void mcpViewNoEnv',
      'void mcpViewNoHeaders',
      'void mcpViewNoCommand',
      'void mcpViewNoUrl',
      'void mcpViewNoConfig',
      'void sessionOwnedResourcesRetired',
      NATIVE_SCHEDULE_CONSUMER_LINES,
      NATIVE_INTERACTIONS_CONSUMER_LINES,
      '',
    ].join('\n'))
    const nativeImport = spawnSync(process.execPath, ['--input-type=module', '-e', [
      "const m = await import('@xmoon76/dsh-pi-tui/native-client')",
      "if (m.NATIVE_CLIENT_API_VERSION !== 2 || typeof m.attachNativeClient !== 'function') process.exit(1)",
    ].join('\n')], {
      cwd: nativeConsumer,
      env: { ...process.env, NODE_PATH: '' },
      encoding: 'utf8',
    })
    check('Native Client imports without any installed DSH package',
      nativeImport.status === 0, nativeImport.stderr.trim())
    const tscPath = createRequire(import.meta.url).resolve('typescript/bin/tsc')
    const nativeTypes = spawnSync(process.execPath, [tscPath, '--noEmit', '--strict',
      '--target', 'ES2022', '--lib', 'ES2022,DOM', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'index.ts'], {
      cwd: nativeConsumer,
      env: { ...process.env, NODE_PATH: '' },
      encoding: 'utf8',
    })
    check('Native Client declarations typecheck without any installed DSH package',
      nativeTypes.status === 0, nativeTypes.stdout.trim() || nativeTypes.stderr.trim())
    // The Client platform Store closure must be REAL build output, not a
    // manifest promise: one reachable Client chunk carries the official Store
    // implementation and no dist module keeps a runtime external import of the
    // three packages. Everything else DSH stays external.
    const distMjs = files.filter(name => name.startsWith('dist/') && name.endsWith('.mjs'))
    const specifiersOf = text => [...text.matchAll(/(?:from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\))/gu)]
      .map(match => match[1] ?? match[2] ?? match[3] ?? match[4])
    const storeClosureNames = ['@deepseek-ai/dsh-client-store', 'zustand', 'immer']
    const externalStoreImports = []
    const storeChunks = []
    let externalDshImports = 0
    let externalCordisImports = 0
    const externalTimelineImports = []
    for (const name of distMjs) {
      const text = readFileSync(join(extracted, name), 'utf8')
      const specifiers = specifiersOf(text)
      for (const specifier of specifiers) {
        if (storeClosureNames.some(packageName => specifier === packageName || specifier.startsWith(`${packageName}/`))) {
          externalStoreImports.push(`${name}: ${specifier}`)
        }
        if (/^@deepseek-ai\/dsh-/u.test(specifier)) externalDshImports += 1
        if (specifier === '@deepseek-ai/dsh-timeline' || specifier.startsWith('@deepseek-ai/dsh-timeline/')) {
          externalTimelineImports.push(`${name}: ${specifier}`)
        }
        if (specifier === '@deepseek-ai/cordis') externalCordisImports += 1
      }
      if (text.includes('createSnapshotStore') && text.includes('defineStore')) storeChunks.push(name)
    }
    check('the Client platform Store is bundled in exactly one Client chunk',
      storeChunks.length === 1, storeChunks.join(', '))
    check('no dist module keeps a runtime external Store/Zustand/Immer import',
      externalStoreImports.length === 0, externalStoreImports.slice(0, 8).join(', '))
    check('no dist module keeps a runtime external Timeline import',
      externalTimelineImports.length === 0, externalTimelineImports.slice(0, 8).join(', '))
    check('other DSH runtime packages remain external',
      externalDshImports > 0 && externalCordisImports > 0,
      `dsh=${String(externalDshImports)} cordis=${String(externalCordisImports)}`)
    const relativeTargets = name => specifiersOf(readFileSync(join(extracted, name), 'utf8'))
      .filter(specifier => specifier.startsWith('./'))
      .map(specifier => `dist/${specifier.slice(2)}`)
    const reachesStore = (entryName, storeName) => {
      if (storeChunks.length !== 1 || !files.includes(entryName)) return false
      const target = storeChunks[0]
      const seen = new Set([entryName])
      const queue = [entryName]
      while (queue.length > 0) {
        const current = queue.shift()
        if (current === target) return true
        for (const next of relativeTargets(current)) {
          if (seen.has(next) || !files.includes(next)) continue
          seen.add(next)
          queue.push(next)
        }
      }
      return false
    }
    check('the Client entry reaches the bundled Store chunk',
      reachesStore('dist/local-client.mjs'), storeChunks[0] ?? '(none)')
    check('the native headless entry reaches the bundled Store chunk',
      reachesStore('dist/native-client.mjs'), storeChunks[0] ?? '(none)')
    check('exports entry dist/extension/unstable.mjs', has('dist/extension/unstable.mjs'))
    check('types dist/extension/advanced.d.mts', has('dist/extension/advanced.d.mts'))
    check('types dist/extension/unstable.d.mts', has('dist/extension/unstable.d.mts'))
    check('exports entry dist/builtins.mjs', has('dist/builtins.mjs'))
    check('types dist/builtins.d.mts', has('dist/builtins.d.mts'))
    check('exports entry dist/visual-tools.mjs', has('dist/visual-tools.mjs'))
    check('types dist/visual-tools.d.mts', has('dist/visual-tools.d.mts'))
    check('exports entry dist/web-preferences.mjs', has('dist/web-preferences.mjs'))
    check('types dist/web-preferences.d.mts', has('dist/web-preferences.d.mts'))
    check('exports entry dist/daemon-launcher.mjs', has('dist/daemon-launcher.mjs'))
    check('types dist/daemon-launcher.d.mts', has('dist/daemon-launcher.d.mts'))
    check('exports entry dist/supervisor-overlay.mjs', has('dist/supervisor-overlay.mjs'))
    check('types dist/supervisor-overlay.d.mts', has('dist/supervisor-overlay.d.mts'))
    check('supervisor-overlay subpath is exported',
      pkg.exports?.['./supervisor-overlay']?.default === './dist/supervisor-overlay.mjs'
        && pkg.exports?.['./supervisor-overlay']?.types === './dist/supervisor-overlay.d.mts',
      JSON.stringify(pkg.exports?.['./supervisor-overlay']))
    check('internal capability markers stay exact',
      pkg.dshPiTuiInternalCapabilities?.osc7577ClientHandoff === 1
        && pkg.dshPiTuiInternalCapabilities?.osc7577ManagedOverlayHandoff === 1
        && pkg.dshPiTuiInternalCapabilities?.supervisorFastOverlay === 1,
      JSON.stringify(pkg.dshPiTuiInternalCapabilities))
    check('dist/startup.mjs stays isolated from supervisor-overlay',
      has('dist/startup.mjs')
        && !readFileSync(join(extracted, 'dist/startup.mjs'), 'utf8').includes('supervisor-overlay'))
    check('exports entry dist/acp-preferences.mjs', has('dist/acp-preferences.mjs'))
    check('types dist/acp-preferences.d.mts', has('dist/acp-preferences.d.mts'))
    check('exports entry dist/host-runtime.mjs', has('dist/host-runtime.mjs'))
    check('types dist/host-runtime.d.mts', has('dist/host-runtime.d.mts'))
    check('internal root-owned Host Runtime artifact dist/host-runtime-owner.mjs', has('dist/host-runtime-owner.mjs'))
    check('exports entry dist/preferences.mjs', has('dist/preferences.mjs'))
    check('types dist/preferences.d.mts', has('dist/preferences.d.mts'))
    // M4-B2-HF: ONE Loader subpath for the legacy Host config carrier. The
    // internal root-owned runtime and private business services must never
    // become public package subpaths or bins.
    check('host-runtime is the only Host Runtime Loader subpath and host-runtime-owner is internal',
      pkg.exports?.['./host-runtime'] !== undefined
        && pkg.exports?.['./host-runtime-owner'] === undefined
        && pkg.exports?.['./file-reference-host'] === undefined
        && pkg.exports?.['./terminal-progress-host'] === undefined
        && pkg.bin === undefined,
      `exports=${Object.keys(pkg.exports ?? {}).join(',')} bin=${JSON.stringify(pkg.bin)}`)
    check('the generated Web roster layer is packaged',
      has('generated/web-access/cordis.patch.yml'),
      'the generated bundle layer must ship or the installed Web rows disappear')
    check('the canonical preferences row is a Loader subpath',
      pkg.exports?.['./preferences'] !== undefined,
      `exports=${Object.keys(pkg.exports ?? {}).join(',')}`)
    check('cordis.patch.yml included', has('cordis.patch.yml'))
    check('no duplicated official preset root', !files.some(name => name.startsWith('config/agent-presets/')))

    // Pinned Darwin native prebuilds: the only `.node` payload the package may
    // ship. The bytes are compared to the pinned upstream Git blob ID, and the
    // tree must not gain any other file or symlink.
    const expectedNative = DARWIN_PREBUILDS.map((entry) => darwinPrebuildPath(entry.arch))
    const nativeFiles = files.filter(name => name.startsWith('dist/native/'))
    const unexpectedNative = nativeFiles.filter(name => !expectedNative.includes(name))
    const nativeSymlinks = nativeFiles.filter(name => lstatSync(join(extracted, name)).isSymbolicLink())
    check('dist/native holds exactly the two pinned Darwin prebuilds',
      unexpectedNative.length === 0 && nativeSymlinks.length === 0,
      [...unexpectedNative, ...nativeSymlinks.map(name => `${name} (symlink)`)].join(', '))
    for (const expected of DARWIN_PREBUILDS) {
      const prebuild = darwinPrebuildPath(expected.arch)
      check(`pinned Darwin ${expected.arch} prebuild ships: ${prebuild}`, has(prebuild))
      if (!has(prebuild)) continue
      const info = lstatSync(join(extracted, prebuild))
      check(`pinned Darwin ${expected.arch} prebuild is a regular file`,
        info.isFile() && !info.isSymbolicLink(), `file=${info.isFile()} symlink=${info.isSymbolicLink()}`)
      const bytes = readFileSync(join(extracted, prebuild))
      check(`pinned Darwin ${expected.arch} prebuild bytes match the upstream Git blob`,
        bytes.length === expected.size && gitBlobSha(bytes) === expected.gitBlob,
        `${bytes.length} bytes, git blob ${gitBlobSha(bytes)}`)
    }
    // The generated preset mirror MUST ship: upstream bundle-patch loading
    // downgrades a missing patch file to a stderr "skipping profile bundle"
    // line, so a stripped mirror would silently drop the whole preset roster
    // from an otherwise-clean install. Assert every dsh.bundle.patch entry
    // (cordis.patch.yml + the four generated preset patches) is packed.
    for (const patch of pkg.dsh?.bundle?.patch ?? []) {
      check(`bundle patch ships: ${patch}`, has(patch.replace('./', '')))
    }
    check('README included', has('README.md'))
    check('English README included', has('README.en.md'))
    check('LICENSE included', has('LICENSE'))
    const packagedLicense = has('LICENSE') ? readFileSync(join(extracted, 'LICENSE'), 'utf8') : ''
    check('LICENSE carries the pinned upstream pi-tui copyright notice',
      packagedLicense.includes('Copyright (c) 2025 Mario Zechner')
        && packagedLicense.includes('The above copyright notice and this permission notice'),
      has('LICENSE') ? '' : 'LICENSE is missing')
    const leaks = files.filter(name => name.includes('test/')
      || name.endsWith('.bak')
      || name.endsWith('.tgz')
      || /^\//.test(name)
      || name.includes('..'))
    check('no test fixtures / backups / nested tarballs / absolute paths', leaks.length === 0,
      leaks.length === 0 ? '' : leaks.join(', '))

    // --- content ---
    const textFiles = files
      .filter(name => /\.(mjs|ts|yml|yaml|json|md)$/.test(name))
      .map(name => join(extracted, name))
    // Leak detection is DYNAMIC, not tied to this machine: the runtime-
    // resolved repo/package/dist roots (realpath) catch THIS checkout's
    // absolute paths on any machine, and the generic patterns catch the
    // common absolute-path shapes (Unix home, macOS Users, CI workspaces,
    // Windows drives) everywhere. The smoke script itself is exempt from
    // the generic patterns: its source deliberately assembles the old
    // /home/xmoon/ marker at runtime (the literal would otherwise trip the
    // check on its own file). The dynamic-root checks still apply to it.
    // After the root-package migration the repository root IS the package
    // root, so both resolve from SCRIPT_DIR with a single `..`.
    const repoRoot = realpathSync(join(SCRIPT_DIR, '..'))
    const packageRoot = realpathSync(PACKAGE_ROOT)
    // The bundle dist may be absent (a smoke run on a raw checkout); the
    // structure checks below already fail loudly for that, so never crash
    // here — realpathSync on a missing dir would throw ENOENT and turn the
    // failure into a bare `tarball-smoke: ...` stderr line.
    const distRoot = join(PACKAGE_ROOT, 'dist')
    const leakRoots = [...new Set([
      repoRoot,
      packageRoot,
      ...(existsSync(distRoot) ? [realpathSync(distRoot)] : []),
    ])]
    const absolutePathPatterns = [
      // The ONLY non-workspace Unix home path this product may embed is the
      // fixed Linuxbrew runtime directory pair. Every other /home/<segment>
      // shape remains a generic leak, including a deeper /home/linuxbrew path.
      /\/home\/(?!linuxbrew\/\.linuxbrew\/(?:bin|sbin)(?:$|["'`]))[^/"']+/,
      /\/Users\/[^/"']+/,
      /\/home\/runner\/work\//,
      /[A-Za-z]:\\[^\\/\r\n"'<>|?*]+\\[^\\/\r\n"'<>|?*]+/,
    ]
    const workspaceLeaks = textFiles.filter(file => {
      const text = readFileSync(file, 'utf8')
      if (leakRoots.some(root => root.length > 1 && text.includes(root))) return true
      if (basename(file) === 'tarball-smoke.mjs') return false
      return absolutePathPatterns.some(pattern => pattern.test(text))
    })
    check('no workspace absolute paths in packaged files', workspaceLeaks.length === 0,
      workspaceLeaks.length === 0 ? '' : workspaceLeaks.join(', '))
    const dist = files.filter(name => name.startsWith('dist/') && name.endsWith('.mjs'))
      .map(name => readFileSync(join(extracted, name), 'utf8'))
    const externalFork = dist.filter(text => /from\s*["']@xmoon76\/pi-tui["']/.test(text) || /require\(\s*["']@xmoon76\/pi-tui["']/.test(text))
    check('bundle does not import @xmoon76/pi-tui externally', externalFork.length === 0,
      externalFork.length === 0 ? '' : `${externalFork.length} file(s) still import the fork`)

    // --- parse ---
    const mjsFiles = files.filter(name => /\.mjs$/.test(name)).map(name => join(extracted, name))
    const badMjs = mjsFiles.filter(file => run(process.execPath, ['--check', file]).status !== 0)
    check('every .mjs parses (node --check)', badMjs.length === 0,
      badMjs.length === 0 ? '' : badMjs.join(', '))
    const ts = loadTypescript()
    const dtsFiles = files.filter(name => /\.d\.mts$/.test(name)).map(name => join(extracted, name))
    if (ts !== undefined) {
      const badDts = dtsFiles.filter(file => !dtsParses(ts, file).ok)
      check('every .d.mts parses (typescript)', badDts.length === 0,
        badDts.length === 0 ? '' : badDts.join(', '))
    } else {
      checks.push(`skip .d.mts parse — typescript unavailable`)
    }

    // --- public .d.mts leak gate (M3/E, round-1/2 review): the shipped
    // declarations must not reference the vendored fork, TuiApp, private
    // screens, or repository source paths. tsdown INLINES types into the
    // .d.mts with `//#region <path>` markers; a fork leak shows up as a
    // region pointing OUTSIDE the package's own src/ (`../pi-tui/...`,
    // `node_modules/@xmoon76/pi-tui/...`) or as fork module names
    // (`src/tui-main-screen.d.ts`), often inside an auto-generated SHARED
    // CHUNK that the SDK entries only re-export. The gate therefore:
    //   (a) scans EVERY dist/*.d.mts (entries AND chunks);
    //   (b) treats any region marker whose path is not this package's own
    //       src/ as a leak (allowlist by construction);
    //   (c) bans fork imports and fork module names anywhere;
    //   (d) bans the bare private identifiers (TuiMainScreen/TuiAltScreen/
    //       TuiApp) line-scoped over every file, skipping comment lines.
    const dtsAll = files.filter(name => name.startsWith('dist/') && name.endsWith('.d.mts'))
    const sdkIdentifiers = [/\bTuiMainScreen\b/, /\bTuiAltScreen\b/, /\bTuiApp\b/]
    const dtsLeaks = []
    for (const name of dtsAll) {
      const text = readFileSync(join(extracted, name), 'utf8')
      const lines = text.split('\n')
      // (b) region markers: allow only `//#region src/<public module>.d.ts`.
      // The ROOT entry (dist/index.d.mts) is the runner's own surface: it
      // legitimately inlines the TuiApp implementation (src/tui-app.d.ts)
      // for the Loader row — it is NOT a third-party SDK entry. Its region
      // is exempted; everything else (chunks, extensions, builtins) must
      // name only the public modules below. The media vocabulary modules
      // (src/client/media/image/types.d.ts, src/domain/media/types.d.ts) are
      // also legitimately inlined into the root entry: the public
      // `commandRejectsImages` signature references `DraftImageStoreLike`,
      // which pulls in the draft vocabulary (and the recalled-ref shape).
      // When a root module named here is retired to its canonical owner, this
      // list must move WITH it — TS8-F1: diag -> runtime/process/diagnostics;
      // TS8-F2: tui-config -> app/config/schema, dsh-profile ->
      // app/bootstrap/profile + client/launcher/profile; TS8-F3: command-policy
      // -> domain/command/policy + domain/shell/danger + app/submission/command-policy,
      // communication-policy -> domain/communication/policy; TS8-F4: subagent-viewer
      // -> app/surface/viewer-policy, task-presentation -> app/surface/task-presentation;
      // TS8-F5: compaction-presentation -> app/surface/compaction-presentation — never
      // gain a new entry for an internal implementation path.
      // `app/host/performance-host` is a public Loader row ENTRY (like
      // `startup`/`builtins`), exposed as the flat `./performance-host`
      // subpath — the nested canonical source path, never a new root module.
      // `app/host/pi-tui-host-runtime` is the M4-B2-HF built-in Host Runtime
      // entry; its two internal feature modules are inlined regions of that
      // entry, not separate public entries.
      // `app/host/extension-config-carrier` is the R8-E PR-1 trusted Config-only
      // carrier row, exposed as the flat `./extension-config` subpath.
      const isRoot = name === 'dist/index.d.mts'
      const isInternalHostOwner = name === 'dist/host-runtime-owner.d.mts'
      if (!isInternalHostOwner && /host-runtime-owner|pi-tui-host-runtime-owner/.test(text)) {
        dtsLeaks.push(`${name}: references internal host-runtime-owner`)
      }
      for (const line of lines) {
        const match = /\/\/#region\s+(\S+)/.exec(line)
        if (match) {
          const regionPath = match[1]
          const allowed = /^src\/(app\/bootstrap\/profile|app\/config\/preferences|app\/config\/schema|app\/host\/acp-preferences|app\/host\/features\/file-reference|app\/host\/features\/terminal-progress|app\/host\/host-runtime-ready|app\/host\/performance-host|app\/host\/pi-tui-host-runtime|app\/host\/extension-config-carrier|app\/host\/visual-tools|app\/host\/web-preferences|app\/remote-process\/daemon-launcher|app\/remote-process\/native-client|app\/remote-process\/native-client-interactions|app\/remote-process\/native-client-files|app\/remote-process\/native-client-fork|app\/remote-process\/native-client-schedule|app\/remote-process\/native-client-mcp|app\/session\/interrupt|app\/submission\/command-policy|app\/submission\/pending-input|app\/surface\/compaction-presentation|app\/surface\/pending-presentation|app\/surface\/task-presentation|app\/surface\/viewer-policy|builtins|client\/launcher\/profile|client\/media\/image\/types|client\/supervisor-overlay\/(?:index|schema|projection)|commands|display-preset|domain\/catalog\/skill|domain\/catalog\/surface|domain\/command\/policy|domain\/communication\/policy|domain\/media\/types|domain\/shell\/danger|extension\/advanced|extension\/advanced-types|extension\/public-types|extension\/service|extension\/slot-map|extension\/unstable|extension\/unstable-types|extensions|index|runtime\/direct\/surface-catalog|runtime\/process\/diagnostics|runtime\/remote\/pi-tui-native-contributions-types|startup)\.d\.ts$/.test(regionPath)
          const rootAllowed = isRoot && /^src\/tui-app\.d\.ts$/.test(regionPath)
          const internalHostOwnerAllowed = isInternalHostOwner && /^src\/app\/host\/pi-tui-host-runtime-owner\.d\.ts$/.test(regionPath)
          if (!allowed && !rootAllowed && !internalHostOwnerAllowed) dtsLeaks.push(`${name}: region ${regionPath}`)
        }
      }
      // (c) fork imports and fork module names anywhere.
      if (/from\s*["']@xmoon76\/pi-tui["']/.test(text)) dtsLeaks.push(`${name}: fork import`)
      if (/packages\/pi-tui/.test(text)) dtsLeaks.push(`${name}: packages/pi-tui path`)
      if (/\b(tui-main-screen|tui-alt-screen)\.d\.ts\b/.test(text)) dtsLeaks.push(`${name}: fork screen module`)
      // (d) bare private identifiers, line-scoped (comments skipped). No
      // exemption: the clean dist has zero TuiApp identifiers anywhere
      // (round-3 finding 1 — the old root exemption was dead code).
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue
        for (const pattern of sdkIdentifiers) {
          if (pattern.test(trimmed)) dtsLeaks.push(`${name}: bare ${pattern}`)
        }
      }
    }
    check('every public .d.mts leaks no private pi-tui / internal paths', dtsLeaks.length === 0,
      dtsLeaks.length === 0 ? '' : dtsLeaks.join('; '))
    // The .mjs bodies must not import the fork externally either (it is
    // bundled) — the existing dist check below covers every .mjs.

    // --- install + runtime ---
    if (skipInstall) {
      checks.push('skip install (TARBALL_SMOKE_SKIP_INSTALL=1)')
    } else {
      let installSucceeded = false
      if (sourceDistribution !== undefined) {
        const sourceInstall = runSourceInstall(tarball, pkg, sourceDistribution, probeDir)
        installSucceeded = sourceInstall.installed
      } else {
        // Qualify the account-level download cache before creating the probe:
        // only the npm child is shared, while this run's probe package, install
        // tree and resolution stay private.
        const npmCacheDirectory = prepareNpmInstallCache({
          tmpBase: workDir,
          override: process.env.DSH_TEST_INSTALL_CACHE_ROOT,
          candidateTarballs: [tarball],
        })
        mkdirSync(probeDir)
        const dshPeers = Object.keys(pkg.peerDependencies ?? {}).filter(isDshPackage)
        // The published bundle is a DSH plugin: the Host owns its peer family.
        // A bare npm project auto-installs each DSH peer independently, mixing
        // stale/latest and next release trains instead of testing a real Host.
        // Include the Host and the exact DSH peers this candidate requires;
        // this is probe-only and does not alter the published peer ranges.
        const dshVersion = npmDshVersion()
        const dependencies = { '@deepseek-ai/dsh': dshVersion }
        for (const name of dshPeers) dependencies[name] = dshVersion
        writeFileSync(join(probeDir, 'package.json'), JSON.stringify({
          name: 'tarball-smoke-probe',
          private: true,
          dependencies,
        }))
        const installLabel = 'tarball installs with exact DSH Host (npm install --omit=dev)'
        const install = run('npm', [
          'install', '--omit=dev', '--no-save',
          '--cache', npmCacheDirectory,
          tarball,
        ], { cwd: probeDir, timeout: 180_000 })
        installSucceeded = install.status === 0
        check(installLabel, installSucceeded, installSucceeded ? '' : resultDetail(install))
      }
      if (installSucceeded) {
        const installed = join(probeDir, 'node_modules', '@xmoon76', 'dsh-pi-tui')
        check('installed package contains dist', existsSync(join(installed, 'dist', 'index.mjs')))
        const installedImport = spawnSync(process.execPath, ['--input-type=module', '-e', [
          "const m = await import('@xmoon76/dsh-pi-tui/native-client')",
          "if (m.NATIVE_CLIENT_API_VERSION !== 2 || typeof m.attachNativeClient !== 'function') process.exit(1)",
        ].join('\n')], { cwd: probeDir, encoding: 'utf8' })
        check('installed Native Client imports through its public subpath',
          installedImport.status === 0, installedImport.stderr.trim())
        writeFileSync(join(probeDir, 'native-client-types.mts'), [
          "import { attachNativeClient, NATIVE_CLIENT_API_VERSION, type NativeCancellableReadResult, type NativeClient, type NativeClientStatus, type NativeHostKernelIdentity, type NativeCreateResult, type NativeFileBytes, type NativeFileDirectoryEntry, type NativeFileDirectoryListing, type NativeFileListInput, type NativeScheduleAtInput, type NativeScheduleCatalogEntry, type NativeScheduleCronInput, type NativeScheduleCreateInput, type NativeScheduleCreateResult, type NativeScheduleDailyInput, type NativeScheduleDeliveryLimits, type NativeScheduleDeliveryReceipt, type NativeScheduleDeliveryRecord, type NativeScheduleDeliveryRetentionBounds, type NativeScheduleEditInput, type NativeScheduleEditResult, type NativeScheduleHistoryInput, type NativeScheduleHistoryPage, type NativeScheduleListInput, type NativeScheduleListResult, type NativeScheduleLocalAtInput, type NativeSchedulePatch, type NativeScheduleRecord, type NativeScheduleRunResult, type NativeScheduleSessionCreateSpec, type NativeScheduleTarget, type NativeScheduleTargetRequest, type NativeScheduleTiming, type NativeScheduleWeeklyInput, type NativeForkResult, type NativeForkSessionOptions, type NativeForkSessionValue, type NativeJob, type NativeJobFollowFrame, type NativeSessionArchiveResult, type NativeStoredImage, type NativePromptResolutionResult, type NativeSession, type NativeSessionChange, type NativeSessionConfiguration, type NativeSessionInfo, type NativeSessionPolicyRead, type NativeSessionProjections, type NativeSessionSearchArchived, type NativeSessionSearchOptions, type NativeSessionSearchProgressState, type NativeSessionSearchResult, type NativeSessionSnapshot, type NativeSessionState, type NativeSessionView, type NativeSessionWaitResult, type NativeOpenResult, type NativeOpenSessionOptions, type NativeScopedMcpEntry, type NativeScopedMcpServer, type NativeSubagentAllowedModelRoute, type NativeSubagentModelSelection, type NativeSubagentModelSettings, type NativeSubagentModelSettingsExpected, type NativeMcpAuthorizationReason, type NativeMcpCloseResult, type NativeMcpProbeFailure, type NativeMcpProbeResult, type NativeMcpProbeSuccess, type NativeMcpRestartResult, type NativeMcpServerStatus, type NativeMcpServerView, type NativeInteractionMode, type NativeInteractionRef, type NativeInteractionRespondResult, type NativeLiveApprovalDecision, type NativeObservedApproval, type NativeObservedInteraction, type NativeObservedInteractionsSnapshot, type NativeObservedQuestion, type NativeQuestionItem, type NativeReadPendingInteractionsOptions, type NativeRespondInteractionOptions, type NativeWorkspaceEnvironment, type NativeWorkspaceEnvironmentCheckResult, type NativeWorkspaceEnvironmentResource, type NativeWorkspaceRoster, type NativeWorkspaceSummary } from '@xmoon76/dsh-pi-tui/native-client'",
          'const version: 2 = NATIVE_CLIENT_API_VERSION',
          'function windowsKernelBirth(kernel: NativeHostKernelIdentity): { pid: number; ownerSid: string; creationFiletime: string } | undefined {',
          '  if (kernel.platform !== "win32") return undefined',
          '  const windows: Extract<NativeHostKernelIdentity, { readonly platform: "win32" }> = kernel',
          '  return { pid: windows.pid, ownerSid: windows.ownerSid, creationFiletime: windows.creationFiletime }',
          '}',
          'void windowsKernelBirth',
          'async function scopedOpen(client: NativeClient, sessionId: string) {',
          '  const options: NativeOpenSessionOptions = { systemPromptAppend: "canary", mcpServers: [{ name: "s", command: "/bin/true", args: [], env: [] }] }',
          '  const result: NativeOpenResult = await client.openSession(sessionId, options)',
          '  return result.kind',
          '}',
          'async function plainOpen(client: NativeClient, sessionId: string) {',
          '  const result: NativeOpenResult = await client.openSession(sessionId)',
          '  return result.kind',
          '}',
          'declare const session: NativeSession',
          'declare const client: NativeClient',
          'async function readSkills() { return await session.skills() }',
          'async function resolvePrompt(client: NativeClient, sessionId: string, requestId: string, signal: AbortSignal): Promise<NativePromptResolutionResult> { return await client.resolvePrompt(sessionId, requestId, { maxMessages: 50, pageLimit: 4, signal }) }',
      'async function promptWithIdentity(session: NativeSession, marker: string) {',
      '  let observed: string | undefined',
      '  const result = await session.prompt({',
      '    content: [{ type: "text", text: marker }],',
      '    onRequestId: requestId => { observed = requestId },',
      '  })',
      '  if (result.kind === "accepted" || result.kind === "unknown") {',
      '    const required: string = result.requestId',
      '    return { required, same: observed === required }',
      '  }',
      '  const correlated: string | undefined = result.requestId',
      '  return { correlated }',
      '}',
      'async function commandOutcome(session: NativeSession, marker: string, bytes: Uint8Array, signal: AbortSignal) {',
      '  const result = await session.command({',
      '    line: `/files inspect ${marker}`,',
      '    attachments: [',
      '      { type: "image", mediaType: "image/png", bytes },',
      '      { type: "file", name: "native-command.txt", bytes },',
      '    ],',
      '    signal,',
      '  })',
      '  if (result.kind === "completed") {',
      '    const commandId: string = result.commandId',
      '    const kind: "success" | "error" = result.result.kind',
      '    return { commandId, kind }',
      '  }',
      '  if (result.kind === "not-matched") return { notMatched: true } as const',
      '  return { failure: result.code, kind: result.kind } as const',
      '}',
      'type CommandStringSignatureRetired = NativeSession["command"] extends (line: string) => Promise<unknown> ? false : true',
      'const commandStringSignatureRetired: CommandStringSignatureRetired = true',
          'type SessionResolvePromptRemoved = "resolvePrompt" extends keyof NativeSession ? false : true',
          'const sessionResolvePromptRemoved: SessionResolvePromptRemoved = true',
          'async function discoverWorkspaces() { const result = await client.listWorkspaces(); if (result.kind === "ok") { const roster: NativeWorkspaceRoster = result.value; const rows: readonly NativeWorkspaceSummary[] = roster.items; return rows.map(row => `${row.workspaceId}:${row.path}:${row.title}:${row.sessionIds.join(",")}:${roster.archivedSessionIds.length}:${roster.pinnedSessionIds.length}`) } return [] }',
          'async function create(workspaceId: string): Promise<NativeCreateResult> { return await client.createSession({ workspaceId }) }',
'async function forkSession(client: NativeClient, sourceSessionId: string, signal: AbortSignal) {',
'  const options: NativeForkSessionOptions = { atSeq: 0, signal }',
'  const result: NativeForkResult = await client.forkSession(sourceSessionId, options)',
'  if (result.kind === "committed") { const value: NativeForkSessionValue = result.value; return value.sessionId }',
'  if (result.kind === "published-with-error") { const workspaceId: string | undefined = result.workspaceId; return [result.sessionId, workspaceId, result.code, result.message] as const }',
'  return [result.kind, result.code] as const',
'}',
'async function listWorkspaceFiles(client: NativeClient, sessionId: string, signal: AbortSignal) {',
'  const input: NativeFileListInput = { path: "/host/workspace", signal }',
'  const result: NativeCancellableReadResult<NativeFileDirectoryListing> = await client.listFiles(sessionId, input)',
'  if (result.kind !== "ok") return [result.kind, result.code] as const',
'  const listing: NativeFileDirectoryListing = result.value',
'  const entries: readonly NativeFileDirectoryEntry[] = listing.entries',
'  const first: NativeFileDirectoryEntry | undefined = entries[0]',
'  const size: number | undefined = first?.size',
'  return [listing.path, listing.truncated, entries.length, size] as const',
'}',
      'async function manageMcpServers(client: NativeClient, name: string, signal: AbortSignal) {',
      '  const roster: NativeCancellableReadResult<readonly NativeMcpServerView[]> = await client.listMcpServers({ signal })',
      '  if (roster.kind === "ok") {',
      '    const rows: readonly NativeMcpServerView[] = roster.value',
      '    const first: NativeMcpServerView | undefined = rows[0]',
      '    if (first !== undefined) {',
      '      const status: NativeMcpServerStatus = first.status',
      '      const reason: NativeMcpAuthorizationReason | undefined = status.state === "waiting-authorization" ? status.reason : undefined',
      '      return [first.configured, status.state, reason] as const',
      '    }',
      '  }',
      '  const probe: NativeCancellableReadResult<NativeMcpProbeResult> = await client.probeMcpServer(name, { signal })',
      '  if (probe.kind === "ok") {',
      '    const value: NativeMcpProbeResult = probe.value',
      '    const closure: NativeMcpCloseResult = { closeConfirmed: value.closeConfirmed, cleanupError: value.cleanupError }',
      '    if (value.ok) {',
      '      const success: NativeMcpProbeSuccess = value',
      '      const tools: readonly string[] = success.toolNames',
      '      return [tools.length, success.truncated, success.durationMs, closure.closeConfirmed] as const',
      '    }',
      '    const failure: NativeMcpProbeFailure = value',
      '    const stage: "connect" | "list" = failure.stage',
      '    return [stage, failure.message, failure.durationMs] as const',
      '  }',
      '  const restart: NativeMcpRestartResult = await client.restartMcpServer(name, { signal })',
      '  return [restart.kind] as const',
      '}',
      'type McpViewNoAuthorization = "authorization" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoAuthorization: McpViewNoAuthorization = true',
      'type McpViewNoEnv = "env" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoEnv: McpViewNoEnv = true',
      'type McpViewNoHeaders = "headers" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoHeaders: McpViewNoHeaders = true',
      'type McpViewNoCommand = "command" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoCommand: McpViewNoCommand = true',
      'type McpViewNoUrl = "url" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoUrl: McpViewNoUrl = true',
      'type McpViewNoConfig = "config" extends keyof NativeMcpServerView ? false : true',
      'const mcpViewNoConfig: McpViewNoConfig = true',
      'async function createInHostCwd(cwd: string): Promise<NativeCreateResult> { return await client.createSession({ cwd, agentPreset: "standard" }) }',
      'async function archiveSession(sessionId: string): Promise<NativeSessionArchiveResult | undefined> { const result = await client.setSessionArchived(sessionId, true); return result.kind === "committed" ? result.value : undefined }',
      'async function subagentSettings() {',
      '  const read = await client.readSubagentModelSettings()',
      '  if (read.kind !== "ok") return [read.kind] as const',
      '  const expected: NativeSubagentModelSettingsExpected = read.value.expected',
      '  const writable: boolean = read.value.writable',
      '  const revision: number = read.value.revision',
      '  const effective: NativeSubagentModelSelection = read.value.effective',
      '  const inherited: NativeSubagentModelSelection = read.value.inherited',
      '  const routes: readonly NativeSubagentAllowedModelRoute[] = effective.allowedModels',
      '  const write = await client.setSubagentModelSettings({ expected, enabled: effective.enabled, allowedModels: routes })',
      '  if (write.kind === "confirmed") { const fresh: NativeSubagentModelSettings = write.value; return [write.kind, fresh.revision] as const }',
      '  if (write.kind === "accepted-unverified" || write.kind === "unknown" || write.kind === "rejected") return [write.kind, write.code] as const',
      '  return [writable, revision, inherited.enabled, write.kind] as const',
      '}',
      'type NumericRevisionIsNotACapture = Parameters<NativeClient["setSubagentModelSettings"]>[0] extends { readonly expected: number } ? false : true',
      'const numericRevisionIsNotACapture: NumericRevisionIsNotACapture = true',
      'type ConfirmedCarriesSettings = Extract<Awaited<ReturnType<NativeClient["setSubagentModelSettings"]>>, { readonly kind: "confirmed" }> extends { readonly value: NativeSubagentModelSettings } ? true : false',
      'const confirmedCarriesSettings: ConfirmedCarriesSettings = true',
          'function publishedId(result: NativeCreateResult): string | undefined { return result.kind === "published-with-error" ? result.sessionId : undefined }',
          'async function catalogKinds() { const models = await client.modelCatalog(); const presets = await client.listPresets(); const permissions = await client.permissionCatalog(); return [models.kind, presets.kind, permissions.kind] as const }',
      'async function rootResources(client: NativeClient, sessionId: string, jobId: string, signal: AbortSignal) {',
      '  const file: NativeCancellableReadResult<NativeFileBytes> = await client.readFile(sessionId, { path: "/host/workspace/README.md", range: { offset: 0, length: 4 }, signal })',
      '  const image: NativeCancellableReadResult<NativeStoredImage> = await client.readAttachment(sessionId, { attachmentId: "attachment-1", mediaType: "image/png", bytes: 1, width: 1, height: 1 }, { signal })',
      '  const stop = await client.stopJob(sessionId, jobId)',
      '  if (stop.kind === "accepted") { const outcome: "requested" | "already-finished" = stop.value.outcome; return { outcome } }',
      '  const frames: string[] = []',
      '  for await (const result of client.followJob(sessionId, jobId, { from: 0, signal })) {',
      '    if (result.kind !== "ok") { frames.push(result.kind); continue }',
      '    const frame: NativeJobFollowFrame = result.value',
      '    if (frame.type === "opened") { const from: number = frame.from; const output: { readonly earliest: number; readonly total: number } = frame.job.output; frames.push(`opened:${from}:${output.earliest}:${output.total}`) }',
      '    else if (frame.type === "output") { const next: number = frame.next; frames.push(`output:${next}:${frame.lossy === true ? "lossy" : "exact"}`) }',
      '    else { const status: NativeJob["status"] = frame.job.status; frames.push(`status:${status}:${frame.job.output.total}`) }',
      '  }',
      '  const release = client.observeJobs(sessionId, result => { if (result.kind === "ok") { const rows: readonly NativeJob[] = result.value; void rows.length } })',
      '  release()',
      '  return { file, image, frames }',
      '}',
      'async function passiveReads(sessionId: string, signal: AbortSignal) {',
      '  const list = await client.listSessions({ signal })',
      '  const searchOptions: NativeSessionSearchOptions = { archived: "include", expanded: true, seen: ["session-a"], continuation: true, signal }',
      '  const archived: NativeSessionSearchArchived = searchOptions.archived ?? "include"',
      '  const search: NativeCancellableReadResult<NativeSessionSearchResult> = await client.searchSessions("literal query", searchOptions)',
      '  if (search.kind === "ok") { const flags: readonly [boolean, boolean, boolean] = [search.value.available, search.value.complete, search.value.hasMore]; const progress: NativeSessionSearchProgressState | undefined = search.value.progressState; void flags; void progress; void archived }',
      '  const info: NativeCancellableReadResult<NativeSessionInfo> = await client.readSessionInfo(sessionId, { signal })',
      '  const state: NativeCancellableReadResult<NativeSessionState> = await client.readSessionState(sessionId, { signal })',
      '  const wait: NativeCancellableReadResult<NativeSessionWaitResult> = await client.waitSession(sessionId, { signal, timeoutMs: 1000, afterSeq: 0, maxMessages: 1 })',
      '  const history = await client.readSession(sessionId, { maxMessages: 10, signal })',
      '  const configuration: NativeCancellableReadResult<NativeSessionConfiguration> = await client.readConfiguration(sessionId, { signal })',
      '  const policy: NativeCancellableReadResult<NativeSessionPolicyRead> = await client.readSessionPolicy(sessionId, { signal })',
      '  return [list, search, info, state, wait, history, configuration, policy] as const',
      '}',
      'async function workspaceEnvironmentAndQueue(session: NativeSession, signal: AbortSignal) {',
      '  const resources: readonly NativeWorkspaceEnvironmentResource[] = [{ kind: "dir", path: "/host/workspace" }, { kind: "dir", path: "/host/extra" }]',
      '  const updated = await client.updateWorkspaceEnvironment("env-1", resources)',
      '  if (updated.kind === "committed") { const environment: NativeWorkspaceEnvironment = updated.value; const firstPath: string | undefined = environment.resources[0]?.path; void firstPath }',
      '  const check: NativeCancellableReadResult<NativeWorkspaceEnvironmentCheckResult> = await client.checkWorkspaceEnvironmentResources(resources, { signal })',
      '  if (check.kind === "ok") { const unavailable: readonly NativeWorkspaceEnvironmentResource[] = check.value.unavailable; void unavailable.length }',
      '  const roster = await client.listWorkspaces()',
      '  if (roster.kind === "ok") { const row = roster.value.items[0]; if (row !== undefined) { const environmentId: string | undefined = row.environmentId; const additionalPaths: readonly string[] | undefined = row.additionalPaths; void environmentId; void additionalPaths } }',
      '  const resumed = await session.resumeQueue()',
      '  return [updated.kind, check.kind, resumed.kind] as const',
      '}',
      'function queueIsNullable(state: NativeSessionState): boolean { return state.queue === null || state.queue.length >= 0 }',
      'function waitOutput(value: NativeSessionWaitResult) { const reason: "idle" | "input-required" | "timeout" = value.reason; const truncated: boolean = value.output.truncated; return { reason, truncated, records: value.output.records.length } }',
      'function policyReady(value: NativeSessionPolicyRead): boolean { return value.kind === "ready" }',
      'function sessionChange(view: NativeSessionView): readonly string[] {',
      '  const change: NativeSessionChange = view.window.change',
      '  if (change.kind === "baseline" || change.kind === "state") return [change.kind, String(view.window.entries.length), String(view.window.revision)]',
      '  if (change.kind === "append") return [change.kind, String(change.entries.length)]',
      '  return [change.kind, change.attemptId, change.entry === undefined ? "no-entry" : change.entry.type]',
      '}',
      'function projectionFace(snapshot: NativeSessionSnapshot): readonly string[] {',
      '  const projections: NativeSessionProjections = snapshot.projections',
      '  if (projections.state === "current") return [projections.state, projections.title === undefined ? "no-title" : String(projections.title)]',
      '  if (projections.reason === "error") return [projections.state, projections.reason, projections.error.code]',
      '  return [projections.state, projections.reason]',
      '}',
      'function sessionAccess(status: NativeClientStatus): "current" | "expired" | "closed" { return status.sessionAccess }',
      'type NativeChangeKinds = NativeSessionChange["kind"]',
      'type ExpectedChangeKinds = "baseline" | "state" | "append" | "settle-assistant"',
      'type ChangeKindsMatch = [NativeChangeKinds] extends [ExpectedChangeKinds] ? ([ExpectedChangeKinds] extends [NativeChangeKinds] ? true : false) : false',
      'const changeKindsMatch: ChangeKindsMatch = true',
      'type RetiredSnapshotFields = Extract<"hasMore" | "loadingOlder" | "historyLoadStatus" | "promptError" | "promptAttempted", keyof NativeSessionSnapshot> extends never ? true : false',
      'const retiredSnapshotFields: RetiredSnapshotFields = true',
      'type RetiredViewField = "reconcileRequired" extends keyof NativeSessionView ? false : true',
      'const retiredViewField: RetiredViewField = true',
      'type RetiredStatusFields = Extract<"activeWrappers" | "liveSockets" | "interactionIdentityGaps", keyof NativeClientStatus> extends never ? true : false',
      'const retiredStatusFields: RetiredStatusFields = true',
      'type OwnedConfigurationRemoved = "configuration" extends keyof NativeSession ? false : true',
      'type AggregatePolicyRemoved = "policy" extends keyof NativeSessionConfiguration ? false : true',
      'type SessionOwnedResourcesRetired = Extract<"readFile" | "readAttachment" | "observeJobs", keyof NativeSession> extends never ? true : false',
      'const sessionOwnedResourcesRetired: SessionOwnedResourcesRetired = true',
      'const ownedConfigurationRemoved: OwnedConfigurationRemoved = true',
      'const aggregatePolicyRemoved: AggregatePolicyRemoved = true',
      'void workspaceEnvironmentAndQueue',
      'void passiveReads',
      'void queueIsNullable',
      'void waitOutput',
      'void policyReady',
      'void sessionChange',
      'void projectionFace',
      'void sessionAccess',
      'void changeKindsMatch',
      'void retiredSnapshotFields',
      'void retiredViewField',
      'void retiredStatusFields',
      'void ownedConfigurationRemoved',
      'void aggregatePolicyRemoved',
          'void attachNativeClient',
          'void version',
          'void readSkills',
          'void resolvePrompt',
      'void promptWithIdentity',
      'void commandOutcome',
      'void commandStringSignatureRetired',
          'void sessionResolvePromptRemoved',
          'void discoverWorkspaces',
          'void create',
          'void publishedId',
          'void catalogKinds',
      'void rootResources',
      'void manageMcpServers',
      'void mcpViewNoAuthorization',
      'void mcpViewNoEnv',
      'void mcpViewNoHeaders',
      'void mcpViewNoCommand',
      'void mcpViewNoUrl',
      'void mcpViewNoConfig',
      'void sessionOwnedResourcesRetired',
      NATIVE_SCHEDULE_CONSUMER_LINES,
      NATIVE_INTERACTIONS_CONSUMER_LINES,
          '',
        ].join('\n'))
        const installedTsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
        const installedTypes = spawnSync(process.execPath, [installedTsc, '--noEmit', '--strict',
          '--target', 'ES2022', '--lib', 'ES2022,DOM', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'native-client-types.mts'], {
          cwd: probeDir,
          encoding: 'utf8',
        })
        check('Native Client declarations typecheck strictly in the installed DSH graph',
          installedTypes.status === 0, installedTypes.stdout.trim() || installedTypes.stderr.trim())
        for (const expected of DARWIN_PREBUILDS) {
          const installedNative = join(installed, darwinPrebuildPath(expected.arch))
          const sourceNative = join(PACKAGE_ROOT, 'packages', 'pi-tui', 'native', 'darwin', 'prebuilds',
            `darwin-${expected.arch}`, 'darwin-platform.node')
          let identical = false
          if (existsSync(installedNative) && existsSync(sourceNative)) {
            const packed = readFileSync(installedNative)
            identical = packed.equals(readFileSync(sourceNative))
              && packed.length === expected.size
              && gitBlobSha(packed) === expected.gitBlob
          }
          check(`installed Darwin ${expected.arch} prebuild is byte-identical to the pinned source asset`, identical)
        }
        if (process.platform === 'darwin' && DARWIN_PREBUILDS.some((entry) => entry.arch === process.arch)) {
          const prebuild = join(installed, darwinPrebuildPath(process.arch))
          const helperScript = `
import { createRequire } from 'node:module'
const require = createRequire(${JSON.stringify(join(probeDir, 'probe.mjs'))})
const helper = require(${JSON.stringify(prebuild)})
for (const key of ['isModifierPressed', 'getText', 'setText', 'getImage', 'getFilePaths']) {
  if (typeof helper[key] !== 'function') throw new Error('missing native export: ' + key)
}
console.log('installed Darwin native helper exposes the pinned five-function API')
`
          const helperRun = run(process.execPath, ['--input-type=module', '-e', helperScript], { cwd: probeDir })
          check('installed Darwin native helper loads and exposes the real API',
            helperRun.status === 0, helperRun.status === 0 ? '' : resultDetail(helperRun))
        } else {
          checks.push(`skip native helper load — this runner is ${process.platform}/${process.arch}`)
        }
        const importRun = run(process.execPath, ['--input-type=module', '-e',
          "Promise.all([import('@xmoon76/dsh-pi-tui'), import('@xmoon76/dsh-pi-tui/startup'),"
            + "import('@xmoon76/dsh-pi-tui/extensions'), import('@xmoon76/dsh-pi-tui/builtins'),"
            + "import('@xmoon76/dsh-pi-tui/extensions/advanced'), import('@xmoon76/dsh-pi-tui/extensions/unstable'),"
            + "import('@xmoon76/dsh-pi-tui/performance-host'), import('@xmoon76/dsh-pi-tui/visual-tools'),"
            + "import('@xmoon76/dsh-pi-tui/host-runtime'), import('@xmoon76/dsh-pi-tui/web-preferences'),"
            + "import('@xmoon76/dsh-pi-tui/daemon-launcher'),"
            + "import('@xmoon76/dsh-pi-tui/acp-preferences'),"
            + "import('@xmoon76/dsh-pi-tui/preferences'),"
            + "import('@xmoon76/dsh-pi-tui/supervisor-overlay')])"
            + ".then(m => { if (m[4].ADVANCED_API_LEVEL !== 1) throw new Error('ADVANCED_API_LEVEL');"
            + "if (m[5].UNSTABLE_API_LEVEL !== 1) throw new Error('UNSTABLE_API_LEVEL');"
            + "if (m[6].name !== 'pi-tui-performance-host') throw new Error('performance-host row');"
            + "if (m[7].name !== 'pi-tui-visual-tools') throw new Error('visual-tools row');"
            // The Loader row has PUBLICLY exported these two tool names since it
            // shipped; dropping them would break a published entry, so the packed
            // package must keep them.
            + "if (m[7].CHART_TOOL_NAME !== 'dsh_pi_tui_chart') throw new Error('CHART_TOOL_NAME');"
            + "if (m[7].SVG_TOOL_NAME !== 'dsh_pi_tui_svg') throw new Error('SVG_TOOL_NAME');"
            + "if (typeof m[7].apply !== 'function') throw new Error('visual-tools apply');"
            + "if (!Array.isArray(m[7].inject)) throw new Error('visual-tools inject');"
            + "if (m[8].name !== 'pi-tui-host-runtime') throw new Error('host-runtime row');"
            + "if (typeof m[8].Config !== 'function' && typeof m[8].Config !== 'object') throw new Error('host-runtime Config');"
            + "if (typeof m[8].apply !== 'function') throw new Error('host-runtime apply');"
            // Legacy Split Host config carrier: must carry no business inject.
            + "if (m[8].inject !== undefined) throw new Error('host-runtime carrier must not declare business inject');"
            + "if (m[9].name !== 'pi-tui-web-preferences') throw new Error('web-preferences row');"
            + "if (typeof m[9].Config !== 'function' && typeof m[9].Config !== 'object') throw new Error('web-preferences Config');"
            + "if (typeof m[9].apply !== 'function') throw new Error('web-preferences apply');"
            + "if (m[10].name !== 'pi-tui-daemon-launcher') throw new Error('daemon-launcher row');"
            + "if (typeof m[10].apply !== 'function') throw new Error('daemon-launcher apply');"
            + "if (!Array.isArray(m[10].inject) || m[10].inject.length === 0) throw new Error('daemon-launcher inject');"
            + "if (m[11].name !== 'pi-tui-acp-preferences') throw new Error('acp-preferences row');"
            + "if (typeof m[11].Config !== 'function' && typeof m[11].Config !== 'object') throw new Error('acp-preferences Config');"
            + "if (typeof m[11].apply !== 'function') throw new Error('acp-preferences apply');"
            + "if (m[12].name !== 'pi-tui-preferences') throw new Error('preferences row');"
            + "if (typeof m[12].Config !== 'function' && typeof m[12].Config !== 'object') throw new Error('preferences Config');"
            + "if (typeof m[12].apply !== 'function') throw new Error('preferences apply');"
            + "if (m[13].SUPERVISOR_OVERLAY_SCHEMA_VERSION !== 1) throw new Error('SUPERVISOR_OVERLAY_SCHEMA_VERSION');"
            + "if (typeof m[13].computeSupervisorOverlayProjection !== 'function') throw new Error('computeSupervisorOverlayProjection');"
            + "if (typeof m[13].verifyManagedSupervisorOverlayFile !== 'function') throw new Error('verifyManagedSupervisorOverlayFile');"
            + "if (typeof m[13].inspectManagedSupervisorOverlayFile !== 'function') throw new Error('inspectManagedSupervisorOverlayFile');"
            + "console.log('imports-ok') })"
            + ".catch(e => { console.error(e.message); process.exit(1) })",
        ], { cwd: probeDir })
        check('all exports entries import', importRun.status === 0 && importRun.stdout.includes('imports-ok'),
          importRun.status === 0 ? '' : importRun.stderr.slice(0, 200))
        const sixelLoad = run(process.execPath, ['--input-type=module', '-e', [
          "import { createRequire } from 'node:module'",
          `const require = createRequire(${JSON.stringify(realpathSync(join(installed, 'dist', 'index.mjs')))})`,
          "const codec = require(require.resolve('sixel'))",
          "if (typeof codec.sixelEncode !== 'function' || typeof codec.introducer !== 'function') throw new Error('missing SIXEL codec functions')",
        ].join('\n')], { cwd: probeDir })
        check('installed SIXEL codec loads from the published bundle',
          sixelLoad.status === 0, sixelLoad.status === 0 ? '' : resultDetail(sixelLoad))
        // The native helper is lazy: merely importing the package must not
        // dlopen the Darwin addon, and on a non-Darwin runner the shipped
        // Mach-O files must never be loaded.
        const nativeLoadRun = run(process.execPath, ['--input-type=module', '-e',
          "const loaded = []; const original = process.dlopen;"
            + "process.dlopen = function (module, filename) { loaded.push(String(filename)); return original.apply(this, arguments) };"
            + "await import('@xmoon76/dsh-pi-tui'); await import('@xmoon76/dsh-pi-tui/startup');"
            + "const darwin = loaded.filter((file) => file.includes('/native/darwin/'));"
            + "if (darwin.length > 0) { console.error('loaded Darwin addon(s) on import: ' + darwin.join(', ')); process.exit(1) }"
            + "console.log('no-darwin-native-on-import')",
        ], { cwd: probeDir })
        check('importing the installed package loads no Darwin prebuild', nativeLoadRun.status === 0
          && nativeLoadRun.stdout.includes('no-darwin-native-on-import'),
          nativeLoadRun.status === 0 ? '' : resultDetail(nativeLoadRun))
        const forkRun = run(process.execPath, ['--input-type=module', '-e',
          // Resolve only: the module must not be installed at all. Any other
          // failure (a broken package.json, a resolver error) is NOT the
          // expected "not found" and must stay a real test failure.
          "try { console.error('resolved ' + import.meta.resolve('@xmoon76/pi-tui')); process.exit(0) }"
            + " catch (error) { if (error?.code === 'ERR_MODULE_NOT_FOUND') process.exit(3);"
            + " console.error(String(error?.code ?? 'unknown') + ': ' + String(error?.message ?? error)); process.exit(1) }",
        ], { cwd: probeDir })
        const forkDetail = forkRun.status === 3
          ? ''
          : `status=${forkRun.status} — ${forkRun.stderr.trim().split('\n')[0]}`
        check('@xmoon76/pi-tui is not resolvable from the installed package (self-contained)',
          forkRun.status === 3, forkDetail)
      }
    }
  } finally {
    if (!keep) rmSync(workDir, { recursive: true, force: true })
  }

  for (const line of checks) console.log(line)
  if (failures.length > 0) {
    console.error(`\ntarball smoke FAILED (${failures.length}):`)
    for (const failure of failures) console.error(`  - ${failure}`)
    process.exit(1)
  }
  console.log('\ntarball smoke passed')
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(`tarball-smoke: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
