#!/usr/bin/env node
/**
 * Real-OS split-process authenticated-link smoke.
 *
 * Installs the candidate tarball into an isolated `pi-tui` profile using the
 * published exact DSH family, then drives the two internal process entries
 * from the installed package directory. The lane proves the lifecycle
 * assertions that still hold plus the first-launch gates:
 *
 *   T01 Host-only composition + official Connection/API-remotes owners
 *   T02 authenticated loopback HTTP + one real WebSocket `$events` generation
 *   T03/T04/T06 unauthenticated, wrong-token, wrong-identity refusals
 *   T05 one mux socket per authenticated peer; old Peer is dead after release
 *   T07 new private files are 0600/0700, final-path symlinks fail closed, existing user modes are accepted
 *   T08 sixteen concurrent Host launches produce exactly one Host
 *   T09 two REAL Surface Clients (distinct PTYs/PIDs) admit to the SAME Host
 *   T09Q two qualification Clients race the ONE qualification-only Client seat
 *   M5B-01 two REAL Surface Clients retain the SAME Session X: shared history
 *                and Host stream, shared pending inbox plus the official
 *                empty-draft Ctrl+S steer of the other Client's occurrence,
 *                two independent same-text submits (never merged), A -> Y
 *                navigation while B keeps writing X, B-only exit
 *   G567 navigation-first forwarded interaction: a no-answer Alt+W hold opens
 *                the existing Session Workspace, the same official request is
 *                re-offered only after its own Session commits, and a loser
 *                never resurrects or produces a second Host settlement
 *   T10/T11/T12 Client normal exit, SIGKILL and SIGTERM leave the Host alive
 *   T13 a physical mux drop clears the generation and the same Host replaces it
 *   T14/T16/T17 forged registry, unresponsive Host, protocol/identity/auth failures
 *                and non-destructive installed-payload drift
 *   T15 a dead Host leaves only a stale candidate; a Client safely starts a new one
 *   T75 the PRODUCT Browser x real Split TUI differential subset
 *                (WP-01..WP-11): token->Cookie->official Web shell,
 *                two-way Session/Turn, Question/Approval first settlement,
 *                TUI crash/resume, Host crash cold resume, `/web` toggle,
 *                locality and the current Browser×Split qualification verdict
 *   T76 FR5-A Subagent settings: two authenticated Split Clients share the
 *                official Limits/Selection sections, one Save verifies partial
 *                success and the stale editor cannot overwrite the Host profile
 *   T73 the official Web frontend runtime toggle on ONE Host: default-off
 *                serving, setEnabled(true) mounting every declared row,
 *                setEnabled(false) while a real TUI holds an accepted Turn (the
 *                Turn settles, the TUI keeps its Session and keeps prompting),
 *                a second enable on the SAME process with a real Chromium run,
 *                a second disable, and the refusing negative lanes
 *   T18 installed package shape and Direct `--help` remain unchanged
 *   T19 signal admission precedes publication; repeated same signals stay idempotent (no ready)
 *   T20 an early forced exit removes the Host-created scratch before profile boot
 *   T21 the official Session-serving rows, the ONE official Workspace registry /
 *                controller pair, and ONE built-in Host Runtime row are ACTIVE
 *   T22/T23/T24 a real Client PID proves official session/list, private PiFile RPC
 *                and the private terminal-progress snapshot over the authenticated link
 *   T25 repeated probes register no duplicate descriptor; Client exit keeps the same Host
 *   T26 Host Runtime row/artifact absence / required official row / Workspace
 *                Controller row disabled / Cookie fail closed, no Ready
 *   T27 a real `workspace` Remote creates a Host Workspace, is idempotent, and
 *                restores its baseline for a later Client PID after generation
 *                replacements
 *
 * Usage: node scripts/split-process-smoke.mjs [path-to-candidate.tgz]
 *        pnpm smoke:split-process -- [path-to-candidate.tgz]
 *
 * Set SPLIT_PROCESS_SMOKE_KEEP=1 to preserve the isolated work directory and
 * SPLIT_PROCESS_TRACE=<path> to append sanitized qualification events (never a
 * token, Cookie or connect URL).
 */

import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  boundedName,
  createSmokeDiagnostics,
  emitInputFailure,
  redactErrorForStep,
  safeFailureSummary,
  smokeArtifactIdentity,
  SplitSmokeAssertionError,
  SplitSmokeInputError,
} from './lib/split-smoke-diagnostics.mjs'
import {
  createSplitSmokeProfile,
  inspectSplitCandidate,
} from './lib/split-smoke-profile.mjs'
import {
  alive,
  createSplitProcessScope,
  findIsolatedProcesses,
  killIsolatedProcesses,
  killTracked,
  seatFree,
  waitForCondition,
} from './lib/split-smoke-processes.mjs'
import {
  casePlatformsOf,
  listDefaultLaneCases,
  listSelectableCases,
  parseSelectionArgs,
  resolveSelection,
  selectedNotVerifiedLine,
  selectedPassLine,
} from './lib/split-smoke-selection.mjs'
import { pinnedSdkVersion } from './lib/split-smoke-sdk.mjs'
import { ENTRY_ADMISSION_MUTATIONS } from './smoke/split-process/entry-admission.mjs'

// Re-exported for the tooling guards that drive the bounded condition wait.
export { waitForCondition }

// The ONE selected-runner surface the macOS CLI dispatch reuses in-process:
// the same registry listing and the same selected execution. Nothing here
// copies the selector grammar.
export {
  printSelectableCases,
  runSelectedCases,
}

/**
 * Select the evidence JSON of exactly one named case. A suite can contain
 * several cases that already carry `evidence`; returning the first one would
 * write another case's artifact to the B0 evidence path.
 */
export function selectedEvidenceFor(verdictReport, caseId) {
  return verdictReport?.find(entry => entry.id === caseId && entry.evidence !== undefined)?.evidence
}


const TRACE_PATH = process.env.SPLIT_PROCESS_TRACE
const KEEP = process.env.SPLIT_PROCESS_SMOKE_KEEP === '1'
/** Qualification-only failure point for the smoke's own finally cleanup proof. */
const FAILPOINT = process.env.SPLIT_PROCESS_SMOKE_FAIL_AFTER
/**
 * Whether THIS run must prove the real Browser case. The CI release-tag lane
 * has no pinned Playwright install, so it legitimately reports the Browser
 * case as NOT_RUN and never claims it; a PR-A qualification run sets this to
 * turn a missing Browser into a hard failure.
 */
const REQUIRE_WEB_BROWSER = process.env.SPLIT_PROCESS_REQUIRE_WEB_BROWSER === '1'
/**
 * M5-W PR-D: whether THIS run must prove the current product Browser x real-TUI
 * differential subset. It defaults OFF and reports `NOT_RUN`; the npm
 * release-tag CI job and a manual PR-D qualification set it to require the
 * current Browser×Split subset. A missing Playwright install, a failed case or
 * an incomplete subset is a hard failure only in this required mode.
 */
const REQUIRE_WEB_PRODUCT = process.env.SPLIT_PROCESS_REQUIRE_WEB_PRODUCT === '1'

let traceFd
/** This run's bounded diagnostics (checkpoints + one default failure report). */
let diagnostics
// The lane's ONE process scope: module-level qualification helpers and the
// full/selected dispatchers resolve the same constructors. A CLI run takes
// exactly one of those paths, so this active set never spans two runs.
const { EntryProcess, SurfaceEntryProcess, activeProcesses, createdProcesses, darwinScope, darwinHostSeatFileFree } = createSplitProcessScope()
/** Detached processes this round owns: PID -> its kernel starttime (if known). */
const trackedProcesses = new Map()
/** Optional DSH_HOME association for a tracked process, supplied by native cases. */
const trackedScopes = new Map()

/** Decide the outer selected-run backstop without overriding a case cleanup refusal. */
export function planRunCleanup({ activeProcesses, trackedProcesses, trackedScopes, dshHome, retainedScopes }) {
  return {
    activeProcesses: [...activeProcesses].filter(run => run.role !== 'host'
      || run.scopeHome === undefined || !retainedScopes.has(run.scopeHome)),
    trackedProcesses: [...trackedProcesses].filter(([pid]) => {
      const scopeHome = trackedScopes.get(pid)
      return scopeHome === undefined || !retainedScopes.has(scopeHome)
    }),
    isolatedHomes: dshHome !== undefined && !retainedScopes.has(dshHome) ? [dshHome] : [],
    preserveWorkDir: retainedScopes.size > 0,
  }
}

/**
 * One business milestone: its bounded NAME is announced on stderr by default
 * (so a long scene keeps visible intermediate progress) and its optional
 * fields go to the explicit SPLIT_PROCESS_TRACE JSONL. Lifecycle scopes
 * (START/DONE/ERROR with durations) stay owned by `diagnostics.runStep`; this
 * function never prints the raw event fields. Never pass a secret.
 */
function trace(event, fields = {}) {
  diagnostics?.checkpoint(event)
  if (TRACE_PATH === undefined || TRACE_PATH === '') return
  if (traceFd === undefined) {
    mkdirSync(dirname(resolve(TRACE_PATH)), { recursive: true })
    traceFd = openSync(TRACE_PATH, 'a', 0o600)
  }
  writeFileSync(traceFd, `${JSON.stringify({ ts: Date.now(), event, ...fields })}\n`)
}

function assert(condition, message) {
  if (!condition) throw new SplitSmokeAssertionError(message)
}

/**
 * Run one selected case AND its verdict admission inside the SAME lifecycle
 * scope. A rejected selected verdict is the case's own ERROR (and therefore the
 * report's `failedStep`), never a post-DONE lane failure attributed to a
 * completed case. Exported for the tooling guard.
 */
export async function runSelectedCase(diagnostics, selectedCase, context) {
  return diagnostics.runStep(`case/${selectedCase.id}`, async () => {
    const result = await selectedCase.run(context)
    assertSelectedVerdict(selectedCase.id, result)
    return result
  })
}

function sleep(ms) {
  return new Promise(resolveSleep => setTimeout(resolveSleep, ms))
}

/**
 * The scoped Darwin surface teardown: the private tmux server of THIS run is
 * stopped only after every pane it created is dead. On Linux this is a no-op
 * (no pane was ever created; the scope never started a tmux server).
 */
async function stopDarwinSurfaceServer() {
  if (process.platform !== 'darwin') return
  await darwinScope.stopServer()
}

/**
 * Install the Darwin surface driver into the platform seam the
 * `SurfaceEntryProcess` constructor reads. The Linux constructor path reads
 * `currentPtyScriptArgv` directly, so the seam only matters on Darwin; a
 * Linux caller of the shared runner must NOT start a tmux server.
 */
function installDarwinSurfaceDriver() {
  if (process.platform !== 'darwin') {
    throw new SplitSmokeInputError(
      'INPUT_PLATFORM_FULL_UNSUPPORTED',
      `INPUT_UNQUALIFIED: INPUT_PLATFORM_FULL_UNSUPPORTED (invalid smoke selection, not a product regression): `
        + `the Darwin surface driver cannot be installed on platform=${process.platform}`,
    )
  }
}

function failpoint(name) {
  if (FAILPOINT === name) throw new Error(`qualification failpoint: ${name}`)
}

async function main(explicitPath) {
  // The input phase has its own failure boundary: nothing exists yet, so the
  // lane may only emit the fixed safe projection (identity when the manifest
  // was readable, processes when none exist).
  let candidate
  try {
    // Input qualification BEFORE any install: the candidate must declare this
    // checkout's exact DSH runtime pin, the same rule the production Client
    // reexec preflight applies to a replacement target.
    candidate = inspectSplitCandidate(explicitPath)
  } catch (error) {
    emitInputFailure({
      lane: 'split-process',
      heading: 'SPLIT_PROCESS_SMOKE',
      error,
      evidencePath: process.env.SPLIT_PROCESS_FAILURE_EVIDENCE,
    })
    throw error
  }
  const { tarball, manifest: candidateManifest, candidateSha256, targetDshVersion } = candidate
  diagnostics = createSmokeDiagnostics({
    lane: 'split-process',
    heading: 'SPLIT_PROCESS_SMOKE',
    marker: 'T',
    runtimeDshPin: targetDshVersion,
    artifacts: [smokeArtifactIdentity('candidate', candidateManifest, candidateSha256)],
  })
  // The startup identity is announced only AFTER preflight qualified it.
  process.stderr.write(`${diagnostics.identityLine()}\n`)
  diagnostics.checkpoint('preflight/candidate-input')
  // The setup itself is inside the same failure boundary: a `mkdtemp`, `mkdir`
  // or `writeFileSync` failure must still leave the safe report AND still remove
  // whatever root was already created, instead of escaping past the cleanup.
  let workDir
  let dshHome
  /** Case-level cleanup refusals that the outer full-lane backstop must not override. */
  const retainedScopes = new Map()
  // The setup itself is inside the same failure boundary: a `mkdtemp`, `mkdir`
  // or `writeFileSync` failure must still leave the safe report AND still remove
  // whatever root was already created, instead of escaping past the cleanup.
  try {
    workDir = mkdtempSync(join(tmpdir(), 'dsh-split-process-'))
    // The cleanup scans this exact DSH_HOME even when the profile installation
    // fails before returning: assign it before the install, not after.
    dshHome = join(workDir, 'dsh-home')
    const installation = createSplitSmokeProfile({ tarball, targetDshVersion, workDir })
    const {
      entries,
      clientPeers,
      base: installedBase,
    } = installation
    trace('client-peer-install', {
      owner: 'active pi-tui profile',
      peers: clientPeers.map(([name, version]) => `${name}@${version}`),
      harnessOwnsClientPeer: false,
    })
    // The whole-lane mutation control injects ONE of the two installed-profile
    // faults the entry-admission case owns, so the patch must exist before the
    // first migrated case boots a Host with this base. The case writes the same
    // two descriptors for its own isolated negative controls.
    const mutationMode = process.env.SPLIT_PROCESS_SMOKE_MUTATION
    const mutation = mutationMode !== undefined && Object.hasOwn(ENTRY_ADMISSION_MUTATIONS, mutationMode)
      ? ENTRY_ADMISSION_MUTATIONS[mutationMode]
      : undefined
    if (mutation !== undefined) writeFileSync(join(workDir, mutation.file), mutation.body)
    // The running mutation wins when present (those cases replace the isolated
    // surface LLM overlay); otherwise the shared install's default stub-LLM
    // patch stays the ONE extra patch.
    const base = mutation === undefined
      ? installedBase
      : { ...installedBase, env: { ...installedBase.env, SPLIT_PROCESS_EXTRA_PATCH: join(workDir, mutation.file) } }
    // The ONE context every migrated case receives: the installed profile facts,
    // the scope-bound process constructors and the lane's single trace/failpoint
    // owner. A case never installs a second profile and never creates a scope.
    const context = {
      installation,
      EntryProcess,
      SurfaceEntryProcess,
      darwinSurface: {
        hostSeatFileFree: darwinHostSeatFileFree,
      },
      entries,
      base,
      workDir,
      dshHome,
      profilePackage: installation.profilePackage,
      tarball,
      candidateSha256,
      targetDshVersion,
      trace,
      failpoint,
      mode: 'full',
      // The scenario's own lifecycle scopes (START/DONE/ERROR) share this ONE
      // diagnostics collector; the runner adds the enclosing case scope.
      runStep: (name, operation) => diagnostics.runStep(name, operation),
      // Backstop only: the case kills its own detached processes first.
      trackDetachedPid: (pid, identity, scopeHome) => {
        trackedProcesses.set(pid, identity)
        if (scopeHome === undefined) trackedScopes.delete(pid)
        else trackedScopes.set(pid, scopeHome)
      },
      untrackDetachedPid: pid => {
        trackedProcesses.delete(pid)
        trackedScopes.delete(pid)
      },
      retainScope: (scopeHome, reason) => retainedScopes.set(scopeHome, reason),
      // The case id a boundary report names (the full lane sets it per scene).
      currentCaseId: undefined,
      /** @see emitBoundaryNotVerified */
      reportBoundary: ({ boundary, reason }) => emitBoundaryNotVerified(context.currentCaseId, { boundary, reason }),
    }
    /**
     * The Full lane IS the default-lane registry: every default-lane case runs
     * once, in the frozen order, and its real return value is recorded. There is
     * no second hand-written case list. Environment-gated native cases (real
     * systemd user-manager qualification) are selectable-only and intentionally
     * excluded from this continuously executed lane.
     */
    const actualCaseResults = []
    for (const registeredCase of listDefaultLaneCases()) {
      context.currentCaseId = registeredCase.id
      const result = await diagnostics.runStep(
        `case/${registeredCase.id}`,
        () => registeredCase.run(context),
      )
      actualCaseResults.push({
        id: registeredCase.id,
        status: typeof result?.status === 'string' ? result.status : 'PASS',
        result,
      })
    }
    const registeredIds = listDefaultLaneCases().map(entry => entry.id)
    const completedIds = actualCaseResults.map(entry => entry.id)
    assert(completedIds.length === registeredIds.length
      && registeredIds.every(id => completedIds.includes(id))
      && new Set(completedIds).size === completedIds.length,
    'T60 the actual case results do not match the frozen registry')
    const resultOf = id => actualCaseResults.find(entry => entry.id === id)
    const statusOf = id => resultOf(id)?.status ?? 'NOT_RUN'
    const requireWebBrowser = process.env.SPLIT_PROCESS_REQUIRE_WEB_BROWSER === '1'
    const requireWebProduct = process.env.SPLIT_PROCESS_REQUIRE_WEB_PRODUCT === '1'
    const webCompositionResult = resultOf('web.official-composition')?.result
    const webToggleResult = resultOf('web.runtime-toggle')?.result
    const webPreferenceResult = resultOf('web.startup-preference')?.result
    const webProductResult = resultOf('web.product-browser-tui')?.result
    const webBrowserVerdict = webCompositionResult?.browser ?? 'NOT_RUN'
    const toggleBrowserVerdict = webToggleResult?.browser ?? 'NOT_RUN'
    // A required Browser run is met by PASS and nothing else. An optional run
    // records the honest NOT_RUN/INCOMPLETE verdict and never claims PASS.
    assert(!requireWebBrowser || (webBrowserVerdict === 'PASS' && toggleBrowserVerdict === 'PASS'),
      `T60 the required real-Browser qualification ended as ${String(webBrowserVerdict)}/${String(toggleBrowserVerdict)}; only PASS qualifies this lane`)
    assert(!requireWebProduct
      || (webProductResult?.status === 'PASS'
        && webProductResult?.browserSubset === 'PASS'),
      `T60 the required product Browser x TUI subset ended as ${String(webProductResult?.browserSubset ?? webProductResult?.status)}`)
    assert(webPreferenceResult?.verified === true, 't74 the Web startup preference qualification did not complete')
    assert(webProductResult?.status === 'NOT_RUN'
      || (webProductResult?.status === 'PASS' && webProductResult?.browserSubset === 'PASS'),
      `t75 the product Browser x TUI subset ended as ${String(webProductResult?.browserSubset ?? webProductResult?.status)}`)
    assert(createHash('sha256').update(readFileSync(tarball)).digest('hex') === candidateSha256,
      'T60 the candidate artifact changed during the split-process qualification')
    const webProductStatus = webProductResult?.status ?? 'NOT_RUN'
    trace('t60', {
      candidate: basename(tarball),
      sha256: candidateSha256,
      dshVersion: targetDshVersion,
      webComposition: webBrowserVerdict === 'PASS'
        ? 'PASS_OFFICIAL_WEB_COMPOSITION_REAL_BROWSER'
        : `NOT_RUN_OR_INCOMPLETE(${webBrowserVerdict})`,
      webBrowser: webBrowserVerdict,
      webRuntimeToggle: toggleBrowserVerdict === 'PASS'
        ? 'PASS_OFFICIAL_WEB_RUNTIME_TOGGLE_REAL_BROWSER'
        : `NOT_RUN_OR_INCOMPLETE(${toggleBrowserVerdict})`,
      webRuntimeToggleBrowser: toggleBrowserVerdict,
      webStartupPreference: webPreferenceResult?.verified === true
        ? 'PASS_PROFILE_AUTOSTART_AND_WEB_ENTRY_REAL_PROCESSES'
        : 'NOT_VERIFIED',
      webProduct: webProductStatus === 'PASS' && webProductResult?.browserSubset === 'PASS'
        ? 'PASS_PRODUCT_BROWSER_X_REAL_TUI'
        : webProductStatus === 'NOT_RUN' ? 'NOT_RUN' : `INCOMPLETE(${String(webProductResult?.browserSubset ?? 'missing')})`,
      webProductStatus,
      webProductBrowserSubset: webProductResult?.browserSubset,
      webProductVerifiedCaseIds: webProductResult?.verifiedCaseIds,
      f2Account: statusOf('account.official-composition') === 'PASS'
        ? 'PASS_OFFICIAL_HOST_REMOTE_CALLBACK_PKCE_TWO_TUI'
        : 'NOT_RUN',
      m4c1: statusOf('bootstrap.host-runtime-disabled') === 'PASS' ? 'PASS_REAL_SPLIT_PROCESS' : 'NOT_RUN',
      m5b: statusOf('multi-client.shared-session-interactions') === 'PASS'
        ? 'pass (two REAL surface Clients retained ONE Session X; shared pending inbox + official Ctrl+S steer of the other Client\'s occurrence; two independent same-text submits stayed two; A -> Y navigation kept B writing X; B-only exit kept A/Host)'
        : 'NOT_RUN',
      m5n: statusOf('navigation.non-destructive-client-lifecycle') === 'PASS'
        ? 'pass (NON-DESTRUCTIVE navigation: /new and /resume left a held-running Host Turn alive -> completed; a RUNNING target projected without an idle wait; already-current no-op; a Host-queued occurrence stayed with X across the Client\'s departure; explicit Busy Esc still aborted the exact Turn)'
        : 'NOT_RUN',
      t44t48: statusOf('recovery.detached-turn-interactions') === 'PASS' ? 'pass' : 'NOT_RUN',
      t49t55: statusOf('recovery.detached-turn-interactions') === 'PASS'
        ? 'pass (T49-T55, including detached pending UNKNOWN, real Gateway owner-stream eligibility, the old-peer protocol negatives and same-PID HMR pending question/approval)'
        : 'NOT_RUN',
      t56t59: statusOf('recovery.client-hmr-signals') === 'PASS' ? 'pass' : 'NOT_RUN',
      t60Status: statusOf('bootstrap.host-runtime-disabled') === 'PASS'
        ? 'PASS_REAL_SPLIT_PROCESS: T01-T66 split-process inventory and T26a restored identity completed; release gates pending the stage-final lane verdict'
        : 'NOT_RUN',
      t61StaleGeneration: statusOf('surface.pty-session-write-recovery') === 'PASS'
        ? 'pass (real mux rollover, one stale write not dispatched, one new-generation commit)' : 'NOT_RUN',
      t62ClientSigint: statusOf('recovery.client-hmr-signals') === 'PASS'
        ? 'pass (business PID SIGINT -> exit 130, client resources released, Host identity kept)' : 'NOT_RUN',
      t63KeyboardExit: statusOf('recovery.client-hmr-signals') === 'PASS'
        ? 'pass (real PTY double Ctrl+C and double Ctrl+D, empty draft)' : 'NOT_RUN',
      t64HostSighup: statusOf('recovery.client-hmr-signals') === 'PASS'
        ? 'pass (process failure, no fabricated settlement, new Host instance on stale discovery)' : 'NOT_RUN',
      t65HostSigkill: statusOf('recovery.client-hmr-signals') === 'PASS'
        ? 'pass (attached Client, no fake success, no cross-Host view continuity, no replayed write)' : 'NOT_RUN',
      t66UnknownWrite: statusOf('recovery.unknown-write-host-death') === 'PASS'
        ? 'pass (ACK-lost write committed once, committing Host killed, cold resume reads it exactly once)' : 'NOT_RUN',
      t57t58HostRows: statusOf('recovery.client-hmr-signals') === 'PASS'
        ? 'pass (every protected Host Loader row kept its live fiber UID across Client-only HMR)' : 'NOT_RUN',
      t26aArtifactMissing: statusOf('bootstrap.runtime-artifact-recovery') === 'PASS'
        ? 'pass (current main real artifact-absent + restored authenticated identity)' : 'NOT_RUN',
      t12PtyHup: statusOf('recovery.client-hmr-signals') === 'PASS'
        ? 'pass (real PTY master close, separate case)' : 'NOT_RUN',
      releaseGates: 'not run by this smoke; stage-final lane records the separate release-gate verdict',
      managedHostNative: 'NOT_RUN_SELECTABLE_ONLY',
    })
    console.log(`split-process registry smoke passed — ${basename(tarball)} × DSH ${targetDshVersion}; cases=${String(actualCaseResults.length)}/${String(registeredIds.length)}; managed-host native cases NOT_RUN (selectable-only); official Web composition ${webBrowserVerdict === 'PASS' ? 'PASS (real Browser)' : `NOT_QUALIFIED (${webBrowserVerdict})`}; official Web runtime toggle ${toggleBrowserVerdict === 'PASS' ? 'PASS (real Browser)' : `NOT_QUALIFIED (${toggleBrowserVerdict})`}; product Web x real TUI ${webProductStatus === 'PASS' && webProductResult?.browserSubset === 'PASS' ? 'PASS (current Browser × Split subset)' : `NOT_RUN (${webProductStatus}/${String(webProductResult?.browserSubset ?? 'missing')})`}`)
  } catch (error) {
    // Report BEFORE the cleanup below: the failure projection must read the
    // still-live process handles, and the work root must still exist while the
    // report is built. The original error is rethrown so the lane still fails.
    diagnostics.reportFailure(error, {
      processes: [...activeProcesses],
      evidencePath: process.env.SPLIT_PROCESS_FAILURE_EVIDENCE,
    })
    throw error
  } finally {
    const cleanupPlan = planRunCleanup({ activeProcesses, trackedProcesses, trackedScopes, dshHome, retainedScopes })
    // A failed assertion must not leave a live Host/Client probe behind; each
    // entry is its own process group leader (`detached: true`). A Darwin
    // surface has NO child process group: its pane is torn down by its own
    // `dispose`, so only Linux entries enter this kill channel.
    for (const run of cleanupPlan.activeProcesses) {
      if (run.platform === 'darwin') continue
      try { process.kill(-run.child.pid, 'SIGKILL') } catch { /* already gone */ }
    }
    for (const [pid, starttime] of cleanupPlan.trackedProcesses) killTracked(pid, starttime, 'SIGKILL')
    for (const scopeHome of cleanupPlan.isolatedHomes) killIsolatedProcesses(scopeHome)
    if (FAILPOINT !== undefined && dshHome !== undefined && !retainedScopes.has(dshHome)) {
      // The failpoint proof reads this run's isolated scene: with no scene (a
      // setup failure before the root existed) there is nothing to prove.
      await proveFailpointCleanup(dshHome)
    }
    if (traceFd !== undefined) {
      closeSync(traceFd)
      traceFd = undefined
    }
    await stopDarwinSurfaceServer()
    if (workDir === undefined) {
      // Nothing was created: setup failed before the work root existed.
    } else if (!KEEP && !cleanupPlan.preserveWorkDir) rmSync(workDir, { recursive: true, force: true })
    else {
      console.error(`preserved split-process environment: ${workDir}`)
      for (const [scopeHome, reason] of retainedScopes) {
        console.error(`retained split-process scope: ${scopeHome}: ${reason}`)
      }
    }
  }
  assert(retainedScopes.size === 0,
    `NOT_QUIESCED: case cleanup refused scope reclamation; preserved split-process environment: ${String(workDir)}`)
}

/**
 * The qualification-only cleanup proof behind `SPLIT_PROCESS_SMOKE_FAIL_AFTER`.
 *
 * Both execution paths use it, and it never reports a Seat verdict it did not
 * check: the names come from the scope directories this run's profile actually
 * published under, and an early failure that created no scope directory reports
 * the check as unchecked instead of a fabricated `free`.
 */
async function proveFailpointCleanup(dshHome) {
  let leftovers = findIsolatedProcesses(dshHome)
  for (let attempt = 0; attempt < 100 && leftovers.length > 0; attempt += 1) {
    await sleep(50)
    killIsolatedProcesses(dshHome)
    leftovers = findIsolatedProcesses(dshHome)
  }
  const scopeRoot = join(dshHome, 'run', 'dsh-pi-tui')
  const scopeIds = existsSync(scopeRoot)
    ? readdirSync(scopeRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
    : []
  let seatsOk = true
  for (const scopeId of scopeIds) {
    // The Host seat and the qualification-only Client seat are the two kernel
    // names one scope can own; a real `surface` Client never binds the second.
    for (const seatName of [`\0dsh-pi-tui-h-${scopeId.slice(0, 40)}`, `\0dsh-pi-tui-c-${scopeId.slice(0, 40)}`]) {
      try {
        await seatFree(seatName, 15_000)
      } catch {
        // The verdict is the fact; the thrown seat text (an abstract socket name
        // derived from this run's scope) is not default output.
        seatsOk = false
        console.error(`FAILPOINT_SEAT_FAILURE seat=${boundedName(seatName)} the Seat stayed owned; see the preserved work root under KEEP`)
        break
      }
    }
    if (!seatsOk) break
  }
  const seats = scopeIds.length === 0 ? 'unchecked' : seatsOk ? 'free' : 'busy'
  console.error(`FAILPOINT_CLEANUP leftovers=${String(leftovers.length)} seats=${seats}`)
  if (leftovers.length > 0 || !seatsOk) process.exitCode = 1
  else console.error('FAILPOINT_CLEANUP_OK')
}

/**
 * Print the ONE registry-backed selectable listing (no tarball, no setup).
 *
 * The registry order IS the execution order a suite or the full lane follows,
 * so the listing prints it verbatim: sorting here would show a bootstrap order
 * that no real run performs. Each row ends with the registry-derived platform
 * support of that case: the fact a selector pre-check refuses on.
 */
function printSelectableCases() {
  process.stdout.write('SPLIT_PROCESS_SELECTABLE_CASES scope=SELECTABLE_ONLY\n')
  for (const entry of listSelectableCases()) {
    process.stdout.write(`suite=${entry.suite} case=${entry.id} title=${entry.title} platforms=${casePlatformsOf(entry)}\n`)
  }
}

/**
 * Fail closed when a selected case returns a verdict that is not SELECTED_PASS
 * material. The Full lane aggregates every result; the selected lane must not
 * turn `BLOCKED`/`INCOMPLETE`/`NOT_RUN` into its one-line PASS.
 *
 * Exported for the tooling guard that drives the real return contract without
 * installing a profile.
 */
export function assertSelectedVerdict(caseId, result) {
  if (caseId === 'acp.po1-uds-ready') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.acpVersionFromInstalledDsh === true
      && result?.listenBeforeRegistry === true
      && result?.permissions0700And0600 === true
      && result?.hostReadyAfterAcp === true
      && result?.independentConnections === true
      && result?.capacityAndBackpressure === true
      && result?.unsupportedSessionMethodsFailClosed === true
      && result?.stoppedAndUnlinked === true
      && result?.staleReclaimedSafely === true
      && result?.noTcpOrStdoutPollution === true
      && result?.originalSplitClientIntact === true,
    `selected ${caseId}: the ACP UDS verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.po1b-opt-in-control') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.defaultOffNoSocket === true
      && result?.runtimeToggle === true
      && result?.runtimeOffDisconnects === true
      && result?.preferenceDoesNotChangeRuntime === true
      && result?.autoStartBindsBeforeReady === true
      && result?.autoStartFalseNoSocket === true
      && result?.recomposeKeepsSameHost === true
      && result?.originalSplitClientIntact === true,
    `selected ${caseId}: the ACP opt-in control verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.po2-session-view') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.acpVersionFromInstalledDsh === true
      && result?.socketPermissions0700And0600 === true
      && result?.tuiAndAcpShareSession === true
      && result?.secondConnectionConflict === true
      && result?.closeReleasesOnlyView === true
      && result?.tuiTurnAfterClose === true
      && result?.newSessionViaHostWorkspace === true
      && result?.closeKeepsSessionResumable === true
      && result?.coldRestartResume === true
      && result?.disconnectReleasesView === true
      && result?.negativesRejected === true
      && result?.hostIdentityKept === true
      && result?.originalSplitClientIntact === true
      && result?.l6EvidenceRecorded === true,
    `selected ${caseId}: the ACP shared Session View verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.stdio-bridge-a1') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.acpVersionFromInstalledDsh === true
      && result?.publicCommandFromInstalledProfile === true
      && result?.protocolOnlyStdout === true
      && result?.singleAdapterChild === true
      && result?.sameHostIdentity === true
      && result?.tuiSessionShared === true
      && result?.promptUpdateClose === true
      && result?.newSessionViaHostWorkspace === true
      && result?.cancelAndPermissionReachable === true
      && result?.largePayloadDrained === true
      && result?.outputBackpressureObserved === true
      && result?.staleSocketFailClosed === true
      && result?.changingStateClassified === true
      && result?.hostMissingDisabledForeignAndMissingEntryFailClosed === true
      && result?.runtimeOffDisconnectsOnlyAdapter === true
      && result?.hostRestartObserved === true
      && result?.commandFamilyStable === true
      && result?.hostTuiKept === true
      && result?.quiesced === true
      && typeof result?.evidence?.candidateSha256 === 'string'
      && /^[0-9a-f]{64}$/u.test(result.evidence.candidateSha256)
      && typeof result?.evidence?.stdoutSha256 === 'string'
      && /^[0-9a-f]{64}$/u.test(result.evidence.stdoutSha256)
      && Number.isInteger(result?.evidence?.pressurePayloadBytes)
      && result.evidence.pressurePayloadBytes > 0
      && typeof result?.evidence?.pressurePayloadSha256 === 'string'
      && /^[0-9a-f]{64}$/u.test(result.evidence.pressurePayloadSha256)
      && result.evidence.observedPayloadBytes === result.evidence.pressurePayloadBytes
      && result.evidence.observedPayloadSha256 === result.evidence.pressurePayloadSha256
      && Number.isInteger(result?.evidence?.stdoutFrames)
      && result.evidence.stdoutFrames > 0,
    `selected ${caseId}: the trusted-profile ACP stdio verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.headless-cli') {
    assert(result?.status === 'PASS'
      && result?.headlessCli === 'PASS'
      && result?.noHostRefusal === true
      && result?.statusPureRead === true
      && result?.enableDisableRoundTrip === true
      && result?.sameHostIdentity === true
      && result?.stdioProtocolClean === true
      && result?.disableClosesPeer === true
      && result?.anonymousPostRefused === true
      && result?.authenticatedStrictRefusals === true
      && result?.crossProfileIsolated === true,
    `selected ${caseId}: the headless ACP CLI verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.headlessCli ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.native-question-form') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.acpProtocolVersion === 1
      && result?.nativeQuestionToolResult === true
      && result?.continuedReplySteered === true
      && result?.declineFailsClosed === true
      && result?.hostIdentityKept === true
      && result?.forms === 3
      && result?.l6EvidenceRecorded === true,
    `selected ${caseId}: the native-question verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.transient-stream-settlement') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.firstChunkBeforeCommit === true
      && result?.noDuplicateAfterJoin === true
      && result?.committedTextMatches === true
      && result?.streamDivergenceFailClosed === true
      && result?.noRewriteResend === true
      && result?.siblingSessionIsolated === true
      && result?.hostIdentityKept === true
      && result?.acpProtocolVersion === 1
      && result?.stopReason === 'end_turn'
      && result?.l6EvidenceRecorded === true,
    `selected ${caseId}: the transient-stream settlement verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.po3a-turn-events') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.acpVersionFromInstalledDsh === true
      && result?.tuiAndAcpShareSession === true
      && result?.promptAcceptedWhileRunning === true
      && result?.ackIsNotCompletion === true
      && result?.acpOnlyOutput === true
      && result?.exactTurnCorrelation === true
      && result?.updatesBeforeStopReason === true
      && result?.tuiAfterPromptHistory === true
      && result?.mixedTurnFailClosed === true
      && result?.twoViewIsolation === true
      && result?.disconnectKeepsHostTurn === true
      && result?.staleGenerationNotReplayed === true
      && result?.outputBackpressureIsolated === true
      && result?.sameConnectionAfterFailure === true
      && result?.hostIdentityKept === true
      && result?.originalSplitClientIntact === true
      && result?.l6EvidenceRecorded === true,
    `selected ${caseId}: the ACP prompt-turn verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.po3b-cancel-approval') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.acpVersionFromInstalledDsh === true
      && result?.queuedCancelRemoved === true
      && result?.runningCancelExactTurn === true
      && result?.idleCancelNoOp === true
      && result?.claimRaceSafe === true
      && result?.cancelDrainBeforeStop === true
      && result?.closeDrainedAndDetached === true
      && result?.acpApprovalOnly === true
      && result?.tuiApprovalOnly === true
      && result?.policyNeverUnbypassed === true
      && result?.lateApprovalNoLeak === true
      && result?.twoViewsIsolated === true
      && result?.queueRemoveSettled === true
      && result?.steerMixedOwnership === true
      && result?.queueEditRetained === true
      && result?.tuiAndAcpShareSession === true
      && result?.hostIdentityKept === true
      && result?.l6EvidenceRecorded === true,
    `selected ${caseId}: the ACP scoped-cancel/approval verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.po4a-content-input') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.imageCapabilityAdvertised === true
      && result?.resourceLinkAdmittedAsText === true
      && result?.imageOnlyAdmitted === true
      && result?.mixedContentOrderPreserved === true
      && result?.largeImageFrameOverOneMiB === true
      && result?.hostRejectedInvalidAndOverLimit === true
      && result?.imageCancelScopedToOwnAdmission === true
      && result?.tuiRemainsActive === true
      && result?.perSessionViewIsolation === true
      && result?.sameSessionReattach === true
      && result?.hostIdentityKept === true
      && result?.readImageVerified === true
      && result?.l6EvidenceRecorded === true
      && result?.po4bMarkdownExact === true
      && result?.po4bHostFileReadable === true
      && result?.po4bHostPermissionDenied === true
      && result?.po4bClientLocalityMeasured === true
      && result?.po4bNoImplicitArtifact === true
      && typeof result?.evidence?.po4b?.sessionId === 'string'
      && result.evidence.po4b.sessionId === result.evidence.sessionId
      && Number.isInteger(result?.evidence?.po4b?.turn)
      && typeof result?.evidence?.po4b?.assistantMessageId === 'string'
      && result.evidence.po4b.assistantMessageId.length > 0
      && result.evidence.po4b.hostPid === result.evidence.hostPid
      && result.evidence.po4b.hostInstanceId === result.evidence.hostInstanceId
      && Array.isArray(result?.evidence?.po4b?.blockSha256)
      && result.evidence.po4b.blockSha256.length === 2
      && result.evidence.po4b.blockSha256.every(digest => typeof digest === 'string' && /^[0-9a-f]{64}$/u.test(digest))
      && typeof result?.evidence?.po4b?.hostReportSha256 === 'string'
      && /^[0-9a-f]{64}$/u.test(result.evidence.po4b.hostReportSha256)
      && result.evidence.po4b.hostMissing === 'ENOENT'
      && result.evidence.po4b.hostUnreadable === 'EACCES'
      && Number.isInteger(result?.evidence?.largeFrameBytes)
      && result.evidence.largeFrameBytes > 1024 * 1024
      && Array.isArray(result?.evidence?.imageProbes)
      && result.evidence.imageProbes.length >= 3,
    `selected ${caseId}: the ACP content-input verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.po4c-content-output') {
    const evidence = result?.evidence
    const imageRefs = evidence?.imageRefs
    const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
    const isRef = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value)
    const isName = value => typeof value === 'string' && value.length > 0
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.assistantTextImageTextOrdered === true
      && result?.largeToolImageCapacity === true
      && result?.largeImageFrameAboveLegacyCap === true
      && result?.capacityPositive === true
      && result?.capacityNegative === true
      && result?.memoryMeasured === true
      && result?.slowPeerIsolated === true
      && result?.siblingAcpAndTuiUnaffected === true
      && result?.reattachAfterFailureClean === true
      && result?.lateReadAfterCloseInert === true
      && result?.noForeignTurnProjected === true
      && result?.hostIdentityKept === true
      && result?.readImageVerified === true
      && result?.l6EvidenceRecorded === true
      && isName(evidence?.sessionId)
      && Number.isInteger(evidence?.hostPid)
      && isName(evidence?.hostInstanceId)
      && Number.isInteger(evidence?.assistant?.turn)
      && isName(evidence?.assistant?.messageId)
      && isRef(evidence?.assistant?.attachmentId)
      && Number.isInteger(evidence?.assistant?.storedBytes)
      && evidence.assistant.storedBytes > 0
      && Number.isInteger(evidence?.assistant?.wireFrameBytes)
      && evidence.assistant.wireFrameBytes > 256 * 1024
      && evidence.assistant.legacyFrameBytes === 256 * 1024
      && Array.isArray(evidence?.assistant?.blockSha256)
      && evidence.assistant.blockSha256.length === 2
      && evidence.assistant.blockSha256.every(isDigest)
      && Number.isInteger(evidence?.tool?.turn)
      && isName(evidence?.tool?.callId)
      && isRef(evidence?.tool?.resultAttachmentId)
      && Number.isInteger(evidence?.tool?.resultStoredBytes)
      && evidence.tool.resultStoredBytes > 0
      && isName(evidence?.tool?.resultMimeType)
      && Number.isInteger(evidence?.tool?.resultFrameBytes)
      && evidence.tool.resultFrameBytes > 256 * 1024
      && isName(imageRefs?.mixed?.name)
      && isName(imageRefs?.tool?.name)
      && imageRefs.mixed.attachmentId === evidence.assistant.attachmentId
      && imageRefs.tool.attachmentId === evidence.tool.resultAttachmentId
      && imageRefs.mixed.attachmentId !== imageRefs.tool.attachmentId
      && imageRefs.mixed.attachmentId === `sha256:${imageRefs.mixed.sha256}`
      && imageRefs.tool.attachmentId === `sha256:${imageRefs.tool.sha256}`
      && isDigest(imageRefs.mixed.sha256)
      && isDigest(imageRefs.tool.sha256)
      && Number.isInteger(imageRefs.mixed.bytes)
      && Number.isInteger(imageRefs.tool.bytes)
      && imageRefs.mixed.bytes > 0
      && imageRefs.tool.bytes > 0
      && imageRefs.mixed.bytes === evidence.assistant.storedBytes
      && imageRefs.tool.bytes === evidence.tool.resultStoredBytes
      && isName(imageRefs.mixed.mediaType)
      && isName(imageRefs.tool.mediaType)
      && imageRefs.tool.mediaType === evidence.tool.resultMimeType
      && imageRefs.mixed.writerPid === evidence.hostPid
      && imageRefs.tool.writerPid === evidence.hostPid
      && evidence?.slowPeer?.backpressureCode === 'LOCAL_ACP_OUTPUT_BACKPRESSURE'
      && isName(evidence?.slowPeer?.siblingSessionId)
      && evidence.slowPeer.siblingSessionId !== evidence.sessionId
      && Number.isInteger(evidence?.slowPeer?.tuiTurn)
      && Number.isInteger(evidence?.slowPeer?.reattachAttempts)
      && evidence.slowPeer.reattachAttempts >= 1
      && evidence?.slowPeer?.lateRead?.releasedAfterDisconnect === true
      && evidence?.slowPeer?.lateRead?.claimHeldBeforeRelease === true
      && evidence.slowPeer.lateRead.attachmentId === evidence.assistant.attachmentId
      && Number.isInteger(evidence?.slowPeer?.lateRead?.hostCloseConnections)
      && evidence.slowPeer.lateRead.hostCloseConnections >= 1
      && Number.isInteger(evidence?.slowPeer?.lateRead?.lateAttempts)
      && evidence.slowPeer.lateRead.lateAttempts >= 1
      && Number.isInteger(evidence?.capacity?.maxImageBytes)
      && Number.isInteger(evidence?.capacity?.maxImagesPerMessage)
      && Number.isInteger(evidence?.capacity?.maxMessageImageBytes)
      && evidence.capacity.maxImageBytes > evidence.capacity.maxMessageImageBytes
      && Number.isInteger(evidence?.capacity?.storedBytes)
      && evidence.capacity.storedBytes > evidence.capacity.maxMessageImageBytes
      && evidence.capacity.storedBytes <= evidence.capacity.maxImageBytes
      && evidence.tool.resultStoredBytes > evidence.capacity.maxMessageImageBytes
      && evidence.tool.resultStoredBytes <= evidence.capacity.maxImageBytes
      && Number.isInteger(evidence?.capacity?.deliveredFrameBytes)
      && evidence.capacity.deliveredFrameBytes > 256 * 1024
      && Number.isInteger(evidence?.capacity?.derivedBudget)
      && evidence.capacity.deliveredFrameBytes <= Math.max(256 * 1024, evidence.capacity.derivedBudget)
      && evidence.tool.resultFrameBytes <= Math.max(256 * 1024, evidence.capacity.derivedBudget)
      && evidence?.boundedTransport?.overBudgetCode === 'LOCAL_ACP_OUTPUT_FRAME_TOO_LARGE'
      && evidence.boundedTransport.noContentOrStopReason === true
      && evidence.boundedTransport.siblingAfterOverflow === true
      && evidence.boundedTransport.tuiAlive === true
      && Number.isInteger(evidence?.memory?.rssBaselineBytes)
      && Number.isInteger(evidence?.memory?.rssPeakBytes)
      && evidence.memory.rssPeakBytes >= evidence.memory.rssBaselineBytes
      && evidence.memory.hostPid === evidence.hostPid
      && evidence.memory.sdkFrameBytes === evidence.assistant.wireFrameBytes
      && evidence.memory.writerBacklogBoundBytes === 256 * 1024,
    `selected ${caseId}: the ACP committed content-output verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.system-prompt-append') {
    const evidence = result?.evidence
    const zero = request => ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']
      .every(id => (request?.markers?.[id] ?? 0) === 0)
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.officialSdkClient === true
      && result?.appendAdvertised === true
      && result?.overrideNotAdvertised === true
      && result?.invalidValuesRejected === true
      && result?.tuiSharedAgent === true
      && result?.acpOwnedPrompt === true
      && result?.siblingIsolated === true
      && result?.closeRetired === true
      && result?.foreignTurnHeld === true
      && result?.formalChildIsolated === true
      && result?.reattachReplaced === true
      && result?.nullCleared === true
      && result?.coldLoadNoCarrier === true
      && result?.explicitResendApplied === true
      && result?.coldHostRestart === true
      && result?.coldResumeNoCarrier === true
      && result?.coldResendOnce === true
      && result?.completePresetSuppressed === true
      && result?.offRetired === true
      && result?.onFreshView === true
      && result?.hostIdentityKept === true
      && evidence?.sharedA?.markers?.A === 1
      && evidence.sharedA.literalPreserved === true
      && evidence.sharedA.harnessIdentity === true
      && evidence?.acpA?.markers?.A === 1
      && evidence?.requestB?.markers?.B === 1
      && evidence.requestB.markers.A === 0
      && evidence?.afterClose?.markers?.A === 0
      && evidence?.requestC?.markers?.C === 1
      && evidence.requestC.markers.A === 0
      && evidence?.heldRequest?.markers?.A === 1
      && zero(evidence?.postHold)
      && zero(evidence?.childRequest)
      && evidence?.requestH?.markers?.H === 1
      && evidence.requestH.markers.C === 0
      && zero(evidence?.cleared)
      && zero(evidence?.coldRequest)
      && evidence?.resendRequest?.markers?.D === 1
      && evidence?.coldBootRequest?.sessionId === result?.sessionA
      && zero(evidence?.coldBootRequest)
      && evidence.coldBootRequest.harnessIdentity === true
      && evidence?.coldResendRequest?.markers?.I === 1
      && evidence.coldResendRequest.markers.A === 0
      && evidence?.completeRequest?.markers?.E === 0
      && evidence.completeRequest.harnessIdentity === false
      && evidence?.offRequest?.markers?.G === 1,
    `selected ${caseId}: the ACP system-prompt-append verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.sdk-content-interoperability') {
    const evidence = result?.evidence
    const input = evidence?.input
    const output = evidence?.output
    const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
    const isRef = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value)
    const isTurn = value => Number.isInteger(value) && value >= 0
    const isHostPid = value => Number.isInteger(value) && value > 0
    const isName = value => typeof value === 'string' && value.length > 0
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.officialSdkClient === true
      && result?.inputResourceLinkExact === true
      && result?.inputImageStoredVerified === true
      && result?.inputLargeImageViaSdk === true
      && result?.inputFileViaSdk === true
      && result?.markdownBlocksExact === true
      && result?.workspaceLocalityProven === true
      && result?.negativeAdmissionNoHostMessage === true
      && result?.assistantBlocksOrdered === true
      && result?.outputImageVerified === true
      && result?.imageOnlyAccepted === true
      && result?.toolResultOrdered === true
      && result?.toolFailedStatusVerified === true
      && result?.missingStoreObjectFailedClosed === true
      && result?.healthyAfterFailure === true
      && result?.tuiHostSurvivedClientClose === true
      && result?.tuiFileCommitted === true
      && result?.assistantFileProjected === true
      && result?.toolFileProjected === true
      && result?.loadFileReplayVerified === true
      && result?.missingStoreFileFailedClosed === true
      && isDigest(evidence?.candidateSha256)
      && evidence?.sdkVersion === pinnedSdkVersion()
      && evidence?.protocolVersion === 1
      && isName(evidence?.actualDshVersion)
      && isHostPid(input?.hostPid)
      && isName(input?.hostInstanceId)
      && isName(input?.sessionId)
      && isRef(input?.imageAttachmentId)
      && isDigest(input?.imageSha256)
      && input.imageAttachmentId === `sha256:${input.imageSha256}`
      && Number.isInteger(input?.largeImageBytes)
      && input.largeImageBytes > 1024 * 1024
      && isTurn(input?.resourceLinkTurn)
      && isTurn(input?.imageTurn)
      && isTurn(input?.markdownTurn)
      && isName(input?.markdownMessageId)
      && isDigest(input?.hostReportSha256)
      && input?.missingPathErrno === 'ENOENT'
      && input?.unreadablePathErrno === 'EACCES'
      && input?.negativeRejectedBeforeMessage === true
      && isRef(input?.po4eFileAttachmentId)
      && isDigest(input?.po4eFileSha256)
      && input.po4eFileAttachmentId === `sha256:${input.po4eFileSha256}`
      && Number.isInteger(input?.po4eFileBytes)
      && input.po4eFileBytes > 0
      && isTurn(input?.po4eFileTurn)
      && isName(input?.po4eFileRpcId)
      && input?.po4eModelHandleCount === 1
      && isDigest(input?.po4eToolSha256)
      && isName(input?.po4eNegativeRetiredReceipt)
      && isName(input?.po4eHeldRetiredReceipt)
      && input?.po4eHeldCloseStopped === true
      && isName(input?.po4eQueuedRetiredReceipt)
      && input?.po4eQueuedTuiTurnCompleted === true
      && isHostPid(output?.hostPid)
      && isName(output?.hostInstanceId)
      && isName(output?.sessionId)
      && output.hostInstanceId !== input.hostInstanceId
      && output.sessionId !== input.sessionId
      && isTurn(output?.assistantTurn)
      && isName(output?.assistantMessageId)
      && isRef(output?.assistantAttachmentId)
      && isDigest(output?.assistantImageSha256)
      && output.assistantAttachmentId === `sha256:${output.assistantImageSha256}`
      && Number.isInteger(output?.assistantImageBytes)
      && output.assistantImageBytes > 0
      && isTurn(output?.imageOnlyTurn)
      && isTurn(output?.toolTurn)
      && isName(output?.toolCallId)
      && isRef(output?.toolAttachmentId)
      && output?.toolStatus === 'completed'
      && isTurn(output?.failedToolTurn)
      && isName(output?.failedToolCallId)
      && output?.failedStatus === 'failed'
      && output?.missingObjectCode === 'ATTACHMENT_NOT_FOUND'
      && output?.acpErrorCode === 'LOCAL_ACP_PROMPT_ATTACHMENT_READ_FAILED'
      && isName(output?.tuiFile?.messageId)
      && isTurn(output?.tuiFile?.turn)
      && isRef(output?.tuiFile?.attachmentId)
      && isName(output?.tuiFile?.name)
      && isDigest(output?.tuiFile?.sha256)
      && output.tuiFile.attachmentId === `sha256:${output.tuiFile.sha256}`
      && Number.isInteger(output?.tuiFile?.bytes)
      && output.tuiFile.bytes > 0
      && output?.tuiFile?.uri
        === `dsh-attachment://sha256/${output.tuiFile.sha256}/${encodeURIComponent(output.tuiFile.name)}`
      && isTurn(output?.assistantFileTurn)
      && isName(output?.assistantFileMessageId)
      && isRef(output?.assistantFileAttachmentId)
      && isDigest(output?.assistantFileSha256)
      && output.assistantFileAttachmentId === `sha256:${output.assistantFileSha256}`
      && Number.isInteger(output?.assistantFileBytes)
      && output.assistantFileBytes > 0
      && isTurn(output?.toolFileTurn)
      && isName(output?.toolFileCallId)
      && isRef(output?.toolFileAttachmentId)
      && isDigest(output?.toolFileSha256)
      && output.toolFileAttachmentId === `sha256:${output.toolFileSha256}`
      && Number.isInteger(output?.toolFileBytes)
      && output.toolFileBytes > 0
      && output?.loadFileResourceCount === 3
      && Array.isArray(output?.loadFileSha256)
      && output.loadFileSha256.length === 3
      && output.loadFileSha256.every(isDigest)
      && output.loadFileSha256[0] === output.tuiFile.sha256
      && output.loadFileSha256[1] === output.assistantFileSha256
      && output.loadFileSha256[2] === output.toolFileSha256
      && output?.missingFileCode === 'ATTACHMENT_NOT_FOUND'
      && output?.missingFileAcpErrorCode === 'LOCAL_ACP_PROMPT_ATTACHMENT_READ_FAILED'
      && isTurn(output?.healthyTurn)
      && output?.hostIdentityKept === true,
    `selected ${caseId}: the independent SDK content verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'account.official-composition') {
    assert(result?.status === 'PASS'
      && result?.browser === 'PASS'
      && result?.verifiedCallback === true
      && result?.pkce === true
      && result?.initialSignedOutWatch === true
      && result?.accountRouteChangedFromStub === true
      && result?.hostTaskKnownFalseObserved === true
      && result?.wrongCodeWithValidPkce === true
      && result?.missingHostBinding === true,
    `selected ${caseId}: the Host/Client Browser callback verdict ended as ${String(result?.browser ?? 'missing')}/${String(result?.status ?? 'missing')}`)
    return
  }
  if (caseId === 'acp.scoped-mcp-b0') {
    const evidence = result?.evidence
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.liveAgentScopedMount === true
      && result?.officialAgentLoopToolCall === true
      && result?.mcpChildStdioCall === true
      && result?.agentBIsolation === true
      && result?.duplicateSameAgentRejected === true
      && result?.globalShadowObserved === true
      && result?.acpCloseKeepsTui === true
      && result?.retireDeferredDuringTuiCall === true
      && result?.retireAfterTerminalClosure === true
      && result?.tuiContinuesAfterRetire === true
      && result?.initialHandshakeFailureRolledBack === true
      && result?.crashCleanupConfirmed === true
      && result?.hostIdentityKept === true
      && result?.l6EvidenceRecorded === true
      && evidence?.schema === 'gacp-b0-evidence/1'
      && evidence?.case_id === 'acp.scoped-mcp-b0'
      && typeof evidence?.candidate_sha256 === 'string' && /^[0-9a-f]{64}$/u.test(evidence.candidate_sha256)
      && typeof evidence?.dsh_version === 'string' && evidence.dsh_version.length > 0
      && Number.isInteger(evidence?.host?.pid) && evidence.host.pid > 0
      && typeof evidence?.host?.instanceId === 'string'
      && typeof evidence?.host?.scopeId === 'string' && evidence.host.scopeId.length === 64
      && typeof evidence?.sessions?.A === 'string' && typeof evidence?.sessions?.B === 'string'
      && evidence.sessions.A !== evidence.sessions.B
      && Number.isInteger(evidence?.mcp?.processPid) && evidence.mcp.processPid > 0
      && typeof evidence?.call?.callId === 'string' && evidence.call.callId.length > 0
      && typeof evidence?.call?.nonceDigest === 'string' && /^[0-9a-f]{64}$/u.test(evidence.call.nonceDigest)
      && Number.isInteger(evidence?.call?.toolResultSeq) && Number.isInteger(evidence?.call?.turnEndSeq)
      && evidence.call.turnEndSeq > evidence.call.toolResultSeq
      && evidence?.negative?.agentBToolVisible === false
      && evidence?.negative?.duplicateRejected === true
      && evidence?.negative?.duplicateServerStarted === false
      && evidence?.negative?.globalShadowObserved === true
      && evidence?.negative?.collisionGuardRequired === true
      && evidence?.negative?.retireDeferredDuringTuiCall === true
      && evidence?.negative?.secretLeak === false
      && evidence?.quiesced === true
      && evidence?.verdict === 'PASS',
    `selected ${caseId}: the Agent-scoped MCP verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}`)
    return
  }
  if (caseId === 'profile.preferences') {
    assert(result?.status === 'PASS'
      && result?.scope === 'REAL_SPLIT_PROCESS_L6'
      && result?.canonicalActive === true
      && result?.persistedAcrossColdHost === true
      && result?.staleRevisionRefused === true
      && result?.twoClientConflictResolved === true,
    `selected ${caseId}: the canonical preferences verdict ended as ${String(result?.status ?? 'missing')}/${String(result?.scope ?? 'missing')}${result?.message === undefined ? '' : `: ${String(result.message)}`}`)
    return
  }
  if (caseId === 'web.startup-preference') {
    assert(result?.verified === true, `selected ${caseId}: the settings/cold-Host verdict was not verified`)
    return
  }
  if (caseId === 'herdr.h1-split-surface') {
    assert(result?.rh01 === 'REAL_SPLIT_PROCESS_L6' && result?.rh02 === 'REAL_SPLIT_PROCESS_L6'
      && result?.rh03 === 'REAL_SPLIT_PROCESS_L6' && result?.hostReportedNothing === true,
    `selected ${caseId}: the Herdr Split verdict ended as ${String(result?.rh01 ?? 'missing')}/${String(result?.rh02 ?? 'missing')}/${String(result?.rh03 ?? 'missing')}`)
    return
  }
  if (caseId === 'herdr.h2-session-publication') {
    assert(result?.rhH2Session === 'REAL_SPLIT_PROCESS_L6' && result?.hostReportedNothing === true,
      `selected ${caseId}: the Herdr H2 Split verdict ended as ${String(result?.rhH2Session ?? 'missing')}`)
    return
  }
  if (caseId === 'herdr.h3-abrupt-lifecycle') {
    assert(result?.status === 'PASS'
      && result?.rhH3ClientCrash === 'REAL_SPLIT_PROCESS_L6'
      && result?.rhH3HostCrash === 'REAL_SPLIT_PROCESS_L6'
      && result?.hostReportedNothing === true,
    `selected ${caseId}: the Herdr H3 abrupt-lifecycle verdict ended as ${String(result?.rhH3ClientCrash ?? 'missing')}/${String(result?.rhH3HostCrash ?? 'missing')}/${String(result?.status ?? 'missing')}`)
    return
  }
  if (caseId === 'web.product-browser-tui') {
    assert(result?.status === 'PASS' && result?.browserSubset === 'PASS',
      `selected ${caseId}: the Browser subset ended as ${String(result?.browserSubset ?? 'missing')}/${String(result?.status ?? 'missing')}`)
    return
  }
  if (caseId === 'web.headless-cli') {
    assert(result?.status === 'PASS' && result?.headlessCli === 'PASS'
      && result?.hostPidUnchanged === true && result?.tokenExchanged === true
      && result?.anonymousPostRefused === true && result?.crossSitePostRefused === true
      && (process.platform === 'linux'
        ? result?.ds01DamagedPayload === 'PASS' && result?.ds02FaultLogs === 'PASS'
        : result?.ds01DamagedPayload === 'NOT_RUN' && result?.ds02FaultLogs === 'NOT_RUN'),
    `selected ${caseId}: the headless CLI verdict ended as ${String(result?.headlessCli ?? 'missing')}/${String(result?.status ?? 'missing')}`)
    return
  }
  if (caseId.startsWith('web.')) {
    assert(result?.status === 'PASS' && result?.browser === 'PASS',
      `selected ${caseId}: the Browser/Web verdict ended as ${String(result?.browser ?? 'missing')}/${String(result?.status ?? 'missing')}`)
    return
  }
  if (caseId.startsWith('managed-host.') || caseId.startsWith('daemon-control.')) {
    // These native cases are environment-gated: manager cases need current-user
    // opt-in and a reachable manager, while basic-daemon cases need neither. An
    // honest NOT_VERIFIED is a valid selected outcome. Anything else
    // (FAIL/BLOCKED/unknown) is a rejected
    // verdict. The selected runner must never turn NOT_VERIFIED into
    // SELECTED_PASS.
    assert(result?.status === 'PASS' || result?.status === 'NOT_VERIFIED',
      `selected ${caseId}: the native verdict ended as ${String(result?.status ?? 'missing')} (only PASS or NOT_VERIFIED are valid)`)
    return
  }
  assert(result?.status === undefined || result?.status === 'PASS',
    `selected ${caseId}: the case returned ${String(result?.status)} instead of a successful verdict`)
}

/**
 * Run ONLY the resolved registry cases in their own isolated installation.
 *
 * This path never calls the full `main()`: no T18, T08, T75 or Browser
 * scenario runs, and the result names the selectable scope only.
 */
async function runSelectedCases(selection) {
  let candidate
  try {
    // A required Browser qualification may only travel with the FULL Web
    // suite: a specific Web --case carries its own Browser requirement, and a
    // non-Web selection must never receive a flag it cannot satisfy.
    const requiresBrowser = process.env.SPLIT_PROCESS_REQUIRE_WEB_BROWSER === '1'
      || process.env.SPLIT_PROCESS_REQUIRE_WEB_PRODUCT === '1'
    if (requiresBrowser && !(selection.mode === 'suite' && selection.suite === 'web')) {
      throw new SplitSmokeInputError('INPUT_SMOKE_SELECTION_INVALID',
        'INPUT_UNQUALIFIED: INPUT_SMOKE_SELECTION_INVALID (invalid smoke selection, not a product regression): '
        + 'a required Browser qualification may only travel with --suite web')
    }
    if (process.env.SPLIT_PROCESS_SMOKE_MUTATION !== undefined) {
      throw new SplitSmokeInputError('INPUT_SMOKE_SELECTION_INVALID',
        'INPUT_UNQUALIFIED: INPUT_SMOKE_SELECTION_INVALID (invalid smoke selection, not a product regression): '
        + 'SPLIT_PROCESS_SMOKE_MUTATION is a full-lane control and cannot be used with --case or --suite')
    }
    candidate = inspectSplitCandidate(selection.candidate)
  } catch (error) {
    emitInputFailure({
      lane: 'split-process',
      heading: 'SPLIT_PROCESS_SMOKE',
      error,
      evidencePath: process.env.SPLIT_PROCESS_FAILURE_EVIDENCE,
    })
    throw error
  }
  const { tarball, candidateSha256, targetDshVersion } = candidate
  diagnostics = createSmokeDiagnostics({
    lane: 'split-process',
    heading: 'SPLIT_PROCESS_SMOKE',
    marker: 'T',
    runtimeDshPin: targetDshVersion,
    artifacts: [smokeArtifactIdentity('candidate', candidate.manifest, candidateSha256)],
  })
  process.stderr.write(`${diagnostics.identityLine()}\n`)
  diagnostics.checkpoint('preflight/candidate-input')

  let workDir
  let dshHome
  /** Collected verdicts, printed ONLY after the scoped cleanup finished. */
  let verdictReport
  /** Case-level cleanup refusals that the outer backstop must not override. */
  const retainedScopes = new Map()
  try {
    workDir = mkdtempSync(join(tmpdir(), 'dsh-split-process-'))
    // The cleanup scans this exact DSH_HOME even when the profile installation
    // fails before returning: assign it before the install, not after.
    dshHome = join(workDir, 'dsh-home')
    const installation = createSplitSmokeProfile({ tarball, targetDshVersion, workDir })
    // Qualification-only: the isolated Client environment is curated, so a
    // selected run's operator-expiry fault switch must be forwarded explicitly
    // (production never sets it; the case files pass their own probes the same
    // way). Without this the switch would silently never reach the Client.
    const operatorExpirySwitch = process.env.SPLIT_PROCESS_CLIENT_EXPIRE_OPERATOR_ONCE
    if (operatorExpirySwitch !== undefined) {
      installation.base.env.SPLIT_PROCESS_CLIENT_EXPIRE_OPERATOR_ONCE = operatorExpirySwitch
      if (process.env.SPLIT_PROCESS_CLIENT_EXPIRE_OPERATOR_AFTER_MS !== undefined) {
        installation.base.env.SPLIT_PROCESS_CLIENT_EXPIRE_OPERATOR_AFTER_MS = process.env.SPLIT_PROCESS_CLIENT_EXPIRE_OPERATOR_AFTER_MS
      }
    }
    diagnostics.checkpoint('setup/profile-install')
    // The SAME context shape the full lane passes to a migrated case; a selected
    // case gets the ONE installation of this run and never expands its own set.
    const context = {
      installation,
      EntryProcess,
      SurfaceEntryProcess,
      darwinSurface: {
        hostSeatFileFree: darwinHostSeatFileFree,
      },
      entries: installation.entries,
      base: installation.base,
      workDir,
      dshHome,
      profilePackage: installation.profilePackage,
      tarball,
      candidateSha256,
      targetDshVersion,
      trace,
      failpoint,
      mode: 'selected',
      // Same lifecycle owner as the full lane: one collector, nested scopes.
      runStep: (name, operation) => diagnostics.runStep(name, operation),
      // Backstop only: the case kills its own detached processes first.
      trackDetachedPid: (pid, identity, scopeHome) => {
        trackedProcesses.set(pid, identity)
        if (scopeHome === undefined) trackedScopes.delete(pid)
        else trackedScopes.set(pid, scopeHome)
      },
      untrackDetachedPid: pid => {
        trackedProcesses.delete(pid)
        trackedScopes.delete(pid)
      },
      retainScope: (scopeHome, reason) => retainedScopes.set(scopeHome, reason),
      // A selected case may drive a process through a PUBLIC command instead of
      // this lane's constructors (for example the installed `daemon start`).
      // Such a case reports the authoritative identity facts here so the
      // machine-readable SELECTED_FACTS line and the quiescence check cover that
      // process exactly like a lane-created child.
      recordProcessIdentity: identity => { createdProcesses.push({ identityFacts: () => identity }) },
      // The current selected case id + the shared boundary reporter: a selected
      // case must be able to publish the same NOT_VERIFIED line as a full-lane
      // scene, and the line has to name the case it belongs to.
      currentCaseId: undefined,
      /** @see emitBoundaryNotVerified */
      reportBoundary: ({ boundary, reason }) => emitBoundaryNotVerified(context.currentCaseId, { boundary, reason }),
    }
    // The per-case verdict and identity facts are COLLECTED here and printed
    // only after the cleanup below: a verdict announced before the scoped
    // servers/work root/processes are quiesced would claim a run the lane has
    // not finished (a cleanup failure must never leave a PASS behind).
    const selected = []
    for (const selectedCase of selection.cases) {
      const createdMark = createdProcesses.length
      context.currentCaseId = selectedCase.id
      const result = await runSelectedCase(diagnostics, selectedCase, context)
      selected.push({
        id: selectedCase.id,
        status: typeof result?.status === 'string' ? result.status : 'PASS',
        reason: typeof result?.reason === 'string' ? result.reason : undefined,
        identities: createdProcesses.slice(createdMark).map(process => process.identityFacts()),
        evidence: result?.evidence === undefined ? undefined : result.evidence,
      })
    }
    assert(createHash('sha256').update(readFileSync(tarball)).digest('hex') === candidateSha256,
      'the candidate artifact changed during the selected qualification')
    verdictReport = selected
  } catch (error) {
    // Report BEFORE the cleanup below: the failure projection must read the
    // still-live process handles, and the work root must still exist while the
    // report is built. The original error is rethrown so the lane still fails.
    diagnostics.reportFailure(error, {
      processes: [...activeProcesses],
      evidencePath: process.env.SPLIT_PROCESS_FAILURE_EVIDENCE,
    })
    throw error
  } finally {
    const cleanupPlan = planRunCleanup({ activeProcesses, trackedProcesses, trackedScopes, dshHome, retainedScopes })
    for (const run of cleanupPlan.activeProcesses) {
      if (run.platform === 'darwin') continue
      try { process.kill(-run.child.pid, 'SIGKILL') } catch { /* already gone */ }
    }
    // The backstop for detached processes a case created and registered: the
    // case's own `finally` already killed them, and a stale entry is a no-op.
    for (const [pid, starttime] of cleanupPlan.trackedProcesses) killTracked(pid, starttime, 'SIGKILL')
    for (const scopeHome of cleanupPlan.isolatedHomes) killIsolatedProcesses(scopeHome)
    if (FAILPOINT !== undefined && dshHome !== undefined && !retainedScopes.has(dshHome)) {
      // The failpoint proof reads this run's isolated scene: with no scene (a
      // setup failure before the root existed) there is nothing to prove.
      await proveFailpointCleanup(dshHome)
    }
    await stopDarwinSurfaceServer()
    // Quiescence is decided BEFORE the private work root is removed: a
    // NOT_QUIESCED run must keep its scene for diagnosis, and no verdict may be
    // printed for a run that still owns a live process.
    if (verdictReport !== undefined && !cleanupPlan.preserveWorkDir) {
      await assertSelectedQuiesced(verdictReport)
      const evidencePath = process.env.SPLIT_PROCESS_B0_EVIDENCE
      const evidence = selectedEvidenceFor(verdictReport, 'acp.scoped-mcp-b0')
      if (typeof evidencePath === 'string' && evidencePath !== '' && evidence !== undefined) {
        mkdirSync(dirname(evidencePath), { recursive: true, mode: 0o700 })
        writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 })
      }
    }
    if (workDir === undefined) {
      // Nothing was created: setup failed before the work root existed.
    } else if (!KEEP && !cleanupPlan.preserveWorkDir) rmSync(workDir, { recursive: true, force: true })
    else {
      console.error(`preserved split-process environment: ${workDir}`)
      for (const [scopeHome, reason] of retainedScopes) {
        console.error(`retained split-process scope: ${scopeHome}: ${reason}`)
      }
    }
  }
  assert(retainedScopes.size === 0,
    `NOT_QUIESCED: case cleanup refused scope reclamation; preserved split-process environment: ${String(workDir)}`)
  // The scoped cleanup finished: only now may the lane name what it proved.
  // A surviving entry process means the run is NOT quiesced, so it cannot
  // print a PASS at all.
  await announceSelectedVerdicts(verdictReport, { candidateSha256, targetDshVersion })
}

/**
 * Decide quiescence for EVERY selected case before any verdict is printed. A
 * survivor means the run cannot claim a PASS for ANY case (its scene stays for
 * diagnosis because the work root is removed only after this check).
 */
async function assertSelectedQuiesced(selected) {
  const leaked = []
  for (const entry of selected) {
    const pids = entry.identities.filter(identity => typeof identity.pid === 'number')
    // A just-killed child is still observable until the OS reaps it: give the
    // scoped cleanup a bounded window before declaring the run non-quiesced.
    const reapDeadline = Date.now() + 5_000
    let survivors = pids.filter(identity => alive(identity.pid))
    while (survivors.length > 0 && Date.now() < reapDeadline) {
      await new Promise(resolveSleep => setTimeout(resolveSleep, 50))
      survivors = pids.filter(identity => alive(identity.pid))
    }
    for (const identity of survivors) leaked.push(`${entry.id}:${identity.role}:${String(identity.pid)}`)
  }
  if (leaked.length > 0) {
    throw new SplitSmokeAssertionError(
      `NOT_QUIESCED: ${String(leaked.length)} selected-run process(es) are still alive after cleanup: `
        + `${leaked.join(', ')} (the private scene is preserved)`,
    )
  }
}

/**
 * Print the collected selected verdicts and their real identity facts AFTER the
 * scoped cleanup. Only a PASS prints `SPLIT_PROCESS_SELECTED_PASS`; an
 * environment-gated NOT_VERIFIED prints its own non-zero line, and a
 * non-quiesced run fails instead of claiming either.
 */
async function announceSelectedVerdicts(selected, candidateFacts) {
  if (selected === undefined) return
  for (const entry of selected) {
    if (entry.status === 'PASS') {
      process.stdout.write(`${selectedPassLine(entry.id, LANE_PLATFORM)}\n`)
    } else {
      process.stdout.write(`${selectedNotVerifiedLine(entry.id, LANE_PLATFORM, entry.reason ?? entry.status)}\n`)
      process.exitCode = 1
    }
    const hosts = entry.identities.filter(identity => identity.role === 'host')
    const clients = entry.identities.filter(identity => identity.role !== 'host')
    // <pid>:<instanceId>:<kernel uniqueId — the macOS process identity fact the
    // plan requires, never a Linux /proc value.
    const hostFacts = hosts
      .map(identity => [
        String(identity.pid),
        identity.instanceId ?? '',
        identity.kernelUniqueId ?? '',
      ].join(':'))
      .join(',')
    const clientFacts = clients.map(identity => String(identity.pid)).join(',')
    const sessionIds = [...new Set(clients.flatMap(identity => identity.sessionIds ?? []))]
    process.stdout.write(
      `SPLIT_PROCESS_SELECTED_FACTS id=${entry.id} platform=${LANE_PLATFORM}`
        + ` candidate=${candidateFacts.candidateSha256} pin=${candidateFacts.targetDshVersion}`
        + ` hosts=${hostFacts === '' ? 'none' : hostFacts} clients=${clientFacts === '' ? 'none' : clientFacts}`
        + ` sessions=${sessionIds.length === 0 ? 'none' : sessionIds.join(',')}`
        + ` quiesced=true\n`,
    )
  }
}

/**
 * The effective platform this lane dispatches on. Production reads the real
 * `process.platform`; the diagnostics input-boundary tests pin `linux` through
 * this one documented override so they can drive the full lane's CANDIDATE
 * preflight from a non-Linux host. Nothing else reads it.
 */
const LANE_PLATFORM = process.env.SPLIT_PROCESS_TEST_PLATFORM === 'linux' ? 'linux' : process.platform

/**
 * The ONE machine-visible NOT_VERIFIED boundary line. A case that deliberately
 * did not execute one qualified scene reports it here, so the evidence carries
 * the fact (never a checkpoint name alone) and a reader can never mistake the
 * boundary for a pass.
 */
function emitBoundaryNotVerified(caseId, { boundary, reason }) {
  assert(typeof boundary === 'string' && boundary !== '', 'a boundary report needs a name')
  assert(typeof reason === 'string' && reason !== '', 'a boundary report needs its blocker')
  process.stdout.write(
    `SPLIT_PROCESS_BOUNDARY_NOT_VERIFIED id=${String(caseId)}`
      + ` platform=${LANE_PLATFORM} boundary=${boundary} reason=${reason}\n`,
  )
}

/** Strict CLI dispatch: `--list`, the old full run, or one selected case set. */
async function runLane() {
  let selection
  try {
    selection = resolveSelection(parseSelectionArgs(process.argv.slice(2)), LANE_PLATFORM)
  } catch (error) {
    // A selector error exists before any reporter: it leaves the ONE fixed
    // input projection and never a work root, an install or a process.
    emitInputFailure({
      lane: 'split-process',
      heading: 'SPLIT_PROCESS_SMOKE',
      error,
      evidencePath: process.env.SPLIT_PROCESS_FAILURE_EVIDENCE,
    })
    throw error
  }
  if (selection.mode === 'list') {
    printSelectableCases()
    return
  }
  if (selection.mode === 'full') {
    // The no-selector whole lane is the Linux full qualification: its
    // `/proc` helpers and `script(1)` PTYs have no Darwin driver in scope, so
    // a Mac caller is refused before the candidate is even inspected instead
    // of pretending the Linux lane was ported.
    if (LANE_PLATFORM !== 'linux') {
      const refusal = new SplitSmokeInputError(
        'INPUT_PLATFORM_FULL_UNSUPPORTED',
        `INPUT_UNQUALIFIED: INPUT_PLATFORM_FULL_UNSUPPORTED (invalid smoke selection, not a product regression): `
          + `the no-selector full lane is Linux-only; platform=${LANE_PLATFORM} runs only --list, --case or --suite`,
      )
      emitInputFailure({
        lane: 'split-process',
        heading: 'SPLIT_PROCESS_SMOKE',
        error: refusal,
        evidencePath: process.env.SPLIT_PROCESS_FAILURE_EVIDENCE,
      })
      throw refusal
    }
    await main(selection.candidate)
    return
  }
  await runSelectedCases(selection)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLane().catch(error => {
    // The stable machine identifier first, then the REAL caught error (stack
    // preferred). `KEEP` no longer decides whether the root cause is visible;
    // it only preserves the temporary scene. A Web-case scope applies the one
    // concrete credential redactor before the text leaves the process.
    console.error(`SPLIT_PROCESS_SMOKE_FAILURE: ${safeFailureSummary(error)}`)
    const failedStep = diagnostics?.failedStep?.()
    const raw = error instanceof Error
      ? (error.stack ?? `${error.name}: ${error.message}`)
      : String(error ?? '')
    console.error(redactErrorForStep(raw, failedStep))
    process.exitCode = 1
  })
}
