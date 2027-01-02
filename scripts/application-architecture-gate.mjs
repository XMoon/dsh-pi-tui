#!/usr/bin/env node
/**
 * @xmoon76/dsh-pi-tui/scripts/application-architecture-gate — CI guard for the
 * long-lived application-layer dependency direction between `src/app/**` owners,
 * `src/runtime/**` semantic/adaptor layers, presentation/TUI modules, and the
 * experimental Remote composition boundary (see `docs/architecture/overview.md`; the
 * enforcement inventory lives in `docs/architecture/host-client.md`).
 *
 * This gate is deliberately separate from `scripts/client-boundary-gate.mjs`:
 *
 *   client-boundary-gate  = Host business coupling debt (which src/ file may
 *                           touch which Host service / Host type)
 *   application-architecture-gate
 *                         = application-layer dependency DIRECTION between the
 *                           `src/app/**` owners, the `src/runtime/**` semantic
 *                           layer, and presentation modules
 *
 * The scanner parses TypeScript ASTs with the repo's existing `typescript`
 * dependency (no new dependency). Supported static forms: `import ... from
 * '...'`, `export ... from '...'`, `import x = require('...')`, and
 * `import('...')` TYPE queries (`type T = import('...').T` / `typeof
 * import(...)`) — a type-only dependency is still a static dependency. All
 * supported production source extensions are scanned (`.ts`, `.tsx`, `.mts`,
 * `.cts`, including their `.d.*` declaration forms), so neither the dependency
 * rules nor the root ledger can be bypassed by choosing `.tsx`; static edges
 * resolve both explicit `.ts`/`.tsx` specifiers and the NodeNext emitted
 * extensions (`.js` -> `.ts`/`.tsx`/`.d.ts`, `.jsx` -> `.tsx`/`.ts`/`.d.ts`,
 * `.mjs` -> `.mts`/`.d.mts`, `.cjs` -> `.cts`/`.d.cts`). A VALUE dynamic
 * `import('...')` call IS parsed (`parseValueDynamicImports`, transparent
 * wrappers unwrapped) and governs the sanctioned lazy backend-loading seam: the
 * Remote lazy-boundary rule admits exactly one such edge, and any rule that
 * opts in with `checksValueDynamicImport` is evaluated against the rest (today
 * the TS4 `app-imports-tui` lock and the TS8-B `runtime-imports-client` lock).
 * The generic rule list stays static-only on
 * purpose so that sanctioned seam is not re-classified. Still out of scope: a
 * non-literal dynamic argument or one containing a `${…}` substitution (a
 * genuinely dynamic expression), CommonJS `require('...')` calls (this tree is
 * ESM), and path aliases (the tsconfigs define no `paths`).
 *
 * Rules enforced:
 *   1. `src/runtime/**` must not import `src/app/**`.
 *   2. Direct wiring is importable ONLY by the composition owners: `src/index.ts`,
 *      `src/app/bootstrap.ts`, `src/app/direct/**` itself, and the
 *      semantic `src/runtime/**`. This covers `app/direct/**` and
 *      `runtime/direct/**` targets for every other module — the non-Direct
 *      application owners (`app/session`, `app/submission`, `app/command`,
 *      `app/surface`) and the whole presentation/presentation-adjacent
 *      surface. A consumer that needs a Direct fact declares its own interface
 *      and the bootstrap injects the implementation, so no Direct import
 *      is required. This is the enumeration-free form of the presentation rule;
 *      one proven historical exception is recorded in
 *      {@link ARCHITECTURE_ALLOWLIST} and is restricted to TYPE-ONLY imports.
 *   3. No application owner or presentation module may import
 *      `src/app/bootstrap.ts`: the dependency direction is
 *      `index -> bootstrap -> owners`, never `owner -> bootstrap`. The
 *      composition root connects owners through narrow injected callbacks; an
 *      owner that reaches back into bootstrap would invert the graph.
 *   4. Nothing statically reachable from `src/startup.ts` may import
 *      experimental Remote composition (`src/runtime/remote/**`,
 *      `src/app/remote/**`, any `@deepseek-ai/dsh-<pkg>/client` or
 *      `/remote` subpath entry, and the `@deepseek-ai/dsh-client-*` /
 *      `@deepseek-ai/dsh-api-*` root entries): the
 *      startup compatibility island stays free of a Remote/Connection static
 *      dependency, including through an intermediate module.
 *   5. `src/app/surface/**` must not construct Direct semantic adapters
 *      (`new Direct<...>(...)`); those belong to
 *      `src/runtime/direct/backend-direct.ts`. The deliberate non-Backend
 *      Direct application owners ({@link DIRECT_APPLICATION_EXCEPTIONS}:
 *      `DirectModelSelectionOwner`; the Direct assistant-stream install is not
 *      a `new` construction) are exempt. Parenthesized / `as`-cast / non-null
 *      constructor references are unwrapped; alias or factory indirection
 *      cannot be resolved statically and is out of scope for this gate.
 *   6. (M3-1 + M3-4 PR1) `app/remote/**` — the Remote composition — may be
 *      reached by a VALUE dynamic `import()` only through the single
 *      sanctioned boundary edge (`runtime/backend-loader.ts` ->
 *      `app/remote/runtime.ts`, the entry module that statically re-exports
 *      the application-runtime aggregate); any other src module dynamically
 *      importing `app/remote/**` fails, and so does a second dynamic target
 *      under the owner. Dynamic imports outside the Remote composition
 *      boundary stay out of scope.
 *   7. (TS1) `src/tui/**` — the terminal presentation layer, including the
 *      `src/commands.ts` command-layer facade/coordinator — must not import
 *      experimental Remote composition (`runtime/remote/**`, `app/remote/**`,
 *      or a Remote package face): terminal presentation consumes
 *      semantic/application-facing contracts only. The existing rules already
 *      forbid Direct implementation imports and `app/bootstrap.ts` there, so
 *      this is the first LONG-LIVED TUI-layer rule; it is extended by the PR
 *      that introduces each later zone.
 *   8. (TS1) `src/runtime/**` must not import `src/tui/**`: the semantic/adaptor
 *      layer never depends on terminal presentation.
 *   9. (TS7/TS8-D) `src/domain/transcript/**` — the ONE transport/UI-neutral
 *      transcript semantic/lifecycle authority — is CLOSED-WORLD: only its own
 *      siblings and two TYPE-ONLY compatibility edges
 *      (`domain/display/icons.ts`, `runtime/assistant-stream-port.ts`)
 *      are admitted; every other relative `src/**` edge (TUI/renderer mechanics,
 *      application currentness, the Direct/Remote adapters, `commands.ts`,
 *      the `src/transcript.ts` facade, any transitional/legacy root, …) fails by default,
 *      including literal dynamic spellings and value imports that would ride on a
 *      type-only allowance. Bare packages keep the PiTui/Tern/Remote package-face
 *      rule. The direction is `PiTui mechanics -> tui/transcript -> domain/transcript`,
 *      and a domain module needing a renderer/application fact means the fact was
 *      misclassified and must be split, never allowlisted. `app/remote/**` and
 *      `runtime/remote/**` are covered by this rule for the subtree.
 *  10. (TS8-A) `src/domain/**` must not import `src/client/**`: the Client-local
 *      capability is the INNER platform layer, exactly like `app/`/`tui/`.
 *  11. (TS8-A) `src/client/**` must not import experimental Remote composition:
 *      Client-local state never depends on the Host transport. The Direct side
 *      is already closed by rule 2.
 *  12. (TS8-B) `src/runtime/**` must not import `src/client/**`: the
 *      Client-local platform capability is the INNER layer (like `app/`/`tui/`),
 *      so the Host semantic/adaptor layer never depends on it.
 *  13. (Phase 0A) `src/tui/surface/**` must not import the `src/tui-app.ts`
 *      composition root in any static, type-only, type-query, `require` or
 *      literal value-dynamic spelling: a surface receives an injected narrow
 *      contract instead of reaching back into the app root.
 *  14. (Phase 1A/1B) `src/tui-app.ts` must not import the 20 hosted overlay /
 *      picker / workspace-viewer modules whose TuiApp usage moved completely
 *      into the hosted overlay/workspace modules under `src/tui/surface/**`
 *      (exact resolved paths: static, type-only, re-export, type-query,
 *      `require` and literal value-dynamic spellings). The facade composes
 *      those surfaces through the hosted overlay/workspace owners; the modules
 *      deliberately retained
 *      for later phases (`tui/panels/approval-dialog.ts`,
 *      `tui/panels/task-quick-accessory.ts`, `tui/panels/history-panel.ts`,
 *      `tui/queue/dock-queue.ts`, `tui/worktree/dock-worktree.ts`,
 *      `tui/timeline/format.ts`) stay
 *      importable.
 *  15. (Phases 2A + 2B + 2C) `src/tui-app.ts` must not import the seventeen
 *      transcript renderer/projection/search modules whose TuiApp usage moved
 *      completely into `src/tui/surface/transcript/**` (exact resolved paths:
 *      static, type-only, re-export, type-query, `require` and literal
 *      value-dynamic spellings): the six Phase 2A renderer modules
 *      (`svg-thumbnail.ts`, `file-attachment.ts`, `diff.ts`, `chart-body.ts`,
 *      `visual-assistant-body.ts`, `compact-text-preview.ts`), the six
 *      Phase 2B projection/disclosure modules (`image-thumbnail.ts`,
 *      `receipt-presentation.ts`, `transcript-render-profile.ts`,
 *      `compact-work.ts`, `focus-activity.ts`, `context-cluster.ts`), and the
 *      five Phase 2C search modules (`interaction/transcript-search.ts`,
 *      `search-presentation.ts`, `search-viewport.ts`,
 *      `assistant-markdown-source-proof.ts`, `app/search-snippet.ts`). The
 *      retained modules (`local-shell-card.ts`, `pending-context.ts`,
 *      `app/search-reveal-helpers.ts`) stay importable until their later
 *      phases.
 *
 * Root source placement (plan §20.3): `scripts/source-root-baseline.json` is a
 * shrinking ledger of the ROOT production modules. A new root module
 * (`src/*.ts|.tsx|.mts|.cts`) must
 * belong to a canonical layer (`app`/`runtime`/`domain`/`client`/`tui`/
 * `extension`) instead; a `legacy` entry that no longer exists, a missing
 * `stable` facade, a duplicate entry, or an unknown schema fails closed. The
 * gate never writes or accepts a new baseline entry.
 *
 * Retired feature directories ({@link RETIRED_SOURCE_DIRECTORIES}) are the
 * directory-level companion: a historical feature directory retired by a
 * completed ownership stage (TS8-A: `src/file-completion/**`) must not
 * reappear — new code belongs to the canonical layer that now owns it.
 *
 * Existing historical exceptions, when a phase proves one, are recorded in
 * {@link ARCHITECTURE_ALLOWLIST} (file + resolved target, TYPE-ONLY only); new
 * entries require an explicit maintainer decision and must not be added to
 * absorb new debt.
 *
 * Usage:
 *   node scripts/application-architecture-gate.mjs            # check (exit 1 on violation)
 *   node scripts/application-architecture-gate.mjs --report   # print scanned zones
 * @module application-architecture-gate
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, dirname, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')

/**
 * Every production source extension the gate scans: `.ts` (including `.d.ts`),
 * `.tsx`, `.mts` and `.cts`. `.tsx` is included deliberately — the root ledger
 * and the TUI-layer dependency rules must not be bypassable by adding a `.tsx`
 * module, and TS4+ presentation work may legitimately use it.
 */
export const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts']

/**
 * Direct application owners that are deliberately NOT Backend adapters and may
 * be constructed outside `runtime/direct/backend-direct.ts`.
 */
export const DIRECT_APPLICATION_EXCEPTIONS = new Set(['DirectModelSelectionOwner'])

/** Import specifiers that count as experimental Remote composition. */
export const REMOTE_COMPOSITION_SPECIFIER =
  /^@deepseek-ai\/dsh-(?:(?:client-|api-)[^/]*$|[^/]+\/(?:client|remote)$)/u

/**
 * The RETIRED lazy boundary pair kept only as names for the negative locks: the
 * module and its dynamic target no longer exist, and no `src/**` module may
 * dynamically import `app/remote/**` at all (see
 * `findRemoteDynamicImportViolations`).
 */
export const RETIRED_REMOTE_LOADER = 'runtime/backend-loader.ts'
export const RETIRED_REMOTE_LOADER_TARGET = 'app/remote/runtime.ts'

/**
 * Existing historical exceptions as `"<src-relative file>:<resolved target>"`.
 * An allowlist entry excuses ONLY a TYPE-ONLY import of that target; a value
 * import of the same target still fails. TS8-F2 emptied it: the legacy settings
 * migration moved into the `app/bootstrap/**` composition zone, where the Direct
 * import is legal, so the historical exception was removed rather than re-pointed.
 * A narrow allowlist may record a proven historical exception; it must never
 * grow to absorb new debt.
 */
export const ARCHITECTURE_ALLOWLIST = []

/**
 * The ONE internal split-Client process-composition entry allowed to lazily
 * import the application composition facade (`app/bootstrap.ts`), and the ONE
 * target that edge may name. The edge is a VALUE dynamic import, executed only
 * after the official `PluginPackages` resolution is live; it is the second
 * real OS process root and does NOT share a Context or plugin service object
 * with the Direct `src/index.ts -> app/bootstrap.ts` edge.
 */
export const PROCESS_COMPOSITION_BOOTSTRAP_ENTRY = 'app/remote-process/local-client-entry.ts'
export const PROCESS_COMPOSITION_BOOTSTRAP_TARGET = 'app/bootstrap.ts'

/**
 * True when `srcRel` belongs to the ONE application composition zone (TS2):
 * the facade (`src/app/bootstrap.ts`) and its cohesive wiring-only helper
 * modules (`src/app/bootstrap/**`). The zone is defined by DIRECTORY, not by
 * an allowlist of helper files, so a new extraction cannot escape the zone
 * rules by picking a new file name.
 */
export function isBootstrapCompositionFile(srcRel) {
  return srcRel === 'app/bootstrap.ts' || srcRel.startsWith('app/bootstrap/')
}

/**
 * True when `srcRel` may import Direct wiring: the composition root
 * (`src/index.ts`), the composition zone (`src/app/bootstrap.ts` +
 * `src/app/bootstrap/**`), the Direct application zone itself
 * (`src/app/direct/**`), and the semantic runtime (`src/runtime/**`).
 *
 * Every other module — including the non-Direct application owners
 * (`app/session`, `app/submission`, `app/command`, `app/surface`) and the whole
 * presentation surface — must consume semantic ports / the `Backend` / narrow
 * injected callbacks. This is the dependency graph and the presentation
 * boundary in enumeration-free form: a consumer that needs a Direct fact
 * declares its own interface and the bootstrap injects the implementation,
 * so no Direct import is ever required.
 */
export function isDirectCompositionFile(srcRel) {
  return srcRel === 'index.ts'
    || isBootstrapCompositionFile(srcRel)
    || srcRel.startsWith('app/direct/')
    || srcRel.startsWith('runtime/')
}

/** True when a resolved target / specifier is experimental Remote composition. */
export function isRemoteComposition(resolved, specifier) {
  return resolved.startsWith('runtime/remote/')
    || resolved.startsWith('app/remote/')
    || REMOTE_COMPOSITION_SPECIFIER.test(specifier)
}

/**
 * The TS8-F process-lifetime sublayer (`src/runtime/process/**`): low-level
 * process lifecycle / failure / diagnostics primitives (`tasks`, `diagnostics`,
 * `disposal`, `errors`). It may use Node process/platform primitives, but it is
 * the INNERMOST runtime layer — never application ownership, terminal
 * presentation, Client-local capability or the Direct/Remote transport
 * adapters. Its edges are owned by the two `runtime-process-*` rules below: the
 * generic `runtime-imports-app|tui|client` rules carve this subtree out, and
 * `direct-import-outside-composition` never applied to `runtime/**`, so the
 * process rule is what closes `runtime/process/**` -> `runtime/direct|remote/**`.
 * The carve-out is scoped to those generic runtime-layer rules only: an
 * INDEPENDENT contract (the bootstrap-composition rule, the Remote dynamic
 * lazy-boundary rule, …) may still report the same file under its own rule id,
 * which is not a double-report of the same invariant.
 */
export function isRuntimeProcessSubtree(srcRel) {
  return srcRel.startsWith('runtime/process/')
}

/** A DSH business/service implementation package (`@deepseek-ai/dsh-*`). The
 * infrastructure packages (`@deepseek-ai/cordis`, `schemastery`, …) and the
 * vendored `@xmoon76/pi-tui` fork are not business/service implementations. */
export function isDshImplementationPackage(specifier) {
  return specifier.startsWith('@deepseek-ai/dsh-')
}

/**
 * The concrete renderer / TuiApp / chrome owners the backend-neutral transcript
 * presentation core must never reach. The forbidden TUI surface is the WHOLE
 * `src/tui/**` layer MINUS the core's own `tui/transcript/**` subtree — an
 * enumeration would silently miss each newly extracted mechanics directory
 * (it already missed `tui/keybindings/**` and `tui/commands/**`), and the rule's
 * contract is "never depend on another concrete TUI mechanics module". A core
 * module that needs something from `src/tui/**` else has a renderer-specific
 * helper that belongs under `tui/components/**` (or stays in TuiApp) and must be
 * split, never allowlisted.
 */
const TRANSCRIPT_CORE_OWN_SUBTREE = 'tui/transcript/'

const TRANSCRIPT_CORE_FORBIDDEN_PACKAGES = ['@xmoon76/pi-tui', '@stencil-hq/tern']

const TRANSCRIPT_CORE_FORBIDDEN_TARGETS = new Set([
  // The TUI command facade/coordinator (the command layer's transitional root).
  'commands.ts',
  'tui-app.ts',
  // TS8-E: the retired root theme module stays a guard (a forwarding shim at
  // the retired path would be silently legal otherwise); the live terminal
  // palette/TUI themes now live at `tui/theme/runtime.ts`, already covered by
  // the `tui/**` prefix rule.
  'theme.ts',
  // The concrete renderer registry moved under the extension boundary (TS8-E);
  // both its retired root path and its canonical `extension/internal/**` path
  // stay forbidden to the core (the root path is a retired-shim guard).
  'renderer-registry.ts',
  'extension/internal/renderer-registry.ts',
  // TS7: the core consumes the canonical `domain/transcript/**` owners
  // directly. The semantic root facade and the three retired semantic roots
  // must never be re-entered (a forwarding shim at a retired path would be
  // silently legal otherwise).
  'transcript.ts',
  'transcript-semantics.ts',
  'context-presentation.ts',
  'transcript-window.ts',
])

/**
 * The Stable extension PUBLIC declaration sources (plan §21 #5): the published
 * package entries and their public type modules. A third-party plugin author
 * must be able to name every public extension contract without reaching the
 * project's TUI implementation, so these modules are a closed public face —
 * the concrete registries under `extension/internal/**` keep their reviewed
 * key-policy / terminal-rendering adapter edges, but the public sources may
 * never import `tui/**` or the `tui-app.ts` facade.
 */
const EXTENSION_PUBLIC_DECLARATION_SOURCES = new Set([
  'extensions.ts',
  'extension/public-types.ts',
  'extension/advanced.ts',
  'extension/advanced-types.ts',
  'extension/unstable.ts',
  'extension/unstable-types.ts',
])

/**
 * True when a `tui/transcript/**` import reaches concrete renderer mechanics.
 * A bare package specifier keeps its bare text as `resolved`, so the vendored
 * fork and the future Tern SDK are matched on the specifier; a relative import
 * arrives canonicalized to its on-disk `src/`-relative target.
 * @param {string} resolved canonicalized target (or bare specifier)
 * @param {string} specifier the raw import specifier
 */
export function isTranscriptRendererMechanics(resolved, specifier) {
  if (TRANSCRIPT_CORE_FORBIDDEN_PACKAGES.some(pkg => specifier === pkg || specifier.startsWith(`${pkg}/`))) return true
  // Any other TUI-layer owner (components, panels, pickers, interaction,
  // keybindings, commands, footer, notification, plugin-manager, …) is
  // mechanics; only the core's own subtree is part of the core.
  if (resolved.startsWith('tui/') && !resolved.startsWith(TRANSCRIPT_CORE_OWN_SUBTREE)) return true
  return TRANSCRIPT_CORE_FORBIDDEN_TARGETS.has(resolved)
}

const DOMAIN_TRANSCRIPT_FORBIDDEN_PACKAGES = ['@xmoon76/pi-tui', '@stencil-hq/tern']

/**
 * The canonical TYPE-ONLY edges the `domain/transcript/**` authority may
 * consume: `domain/display/icons.ts` because the domain carries the existing
 * `IconSemantic` compatibility field and the canonical neutral icon vocabulary
 * now lives there (TS8-D), and the neutral structural live port (plan §18)
 * whose data vocabulary is transport-neutral. The closed-world contract admits
 * ONLY the type spelling of these two owners; value and literal-dynamic
 * spellings stay forbidden so the semantic authority never takes a runtime
 * dependency on them.
 */
const DOMAIN_TRANSCRIPT_TYPE_ONLY_EDGES = new Set([
  'domain/display/icons.ts',
  'runtime/assistant-stream-port.ts',
])

/**
 * The TS7/TS8-D sublayer contract for `domain/transcript/**`, expressed
 * CLOSED-WORLD: every relative edge must be either
 *   - a `domain/transcript/**` sibling, or
 *   - a TYPE-ONLY import of one of {@link DOMAIN_TRANSCRIPT_TYPE_ONLY_EDGES}.
 * Anything else (`tui/**`, `app/**`, `runtime/direct|remote/**`, `commands.ts`,
 * `search-overlay.ts`, `transcript.ts`, `theme.ts`, `tui-app.ts`/
 * `renderer-registry.ts`, any transitional or legacy root module, …) FAILS by
 * default, so a future escape hatch must be added deliberately instead of being
 * missed by a forbidden list. TS8-D removed the last transitional root VALUE
 * edge: the set is empty and can never grow back through this rule.
 *
 * Bare package specifiers keep the long-lived package-face contract: the vendored
 * PiTui fork, the Tern SDK and experimental Remote composition faces are
 * forbidden; official DSH semantic packages stay allowed (the client-boundary
 * gate owns Host-service coupling).
 *
 * The four generic `domain-imports-*` / Direct rules exclude this subtree from
 * their `applies` (see {@link isDomainTranscriptSubtree}), so this rule is the
 * single owner of its static AND literal-dynamic edges.
 * @param {string} resolved canonicalized target (or bare specifier)
 * @param {string} specifier the raw import specifier
 * @param {{ typeOnly?: boolean }} [meta] the edge kind (defaults to a value edge)
 * @returns {boolean} true when the edge violates the contract
 */
export function isDomainTranscriptBackendMechanics(resolved, specifier, meta = {}) {
  if (DOMAIN_TRANSCRIPT_FORBIDDEN_PACKAGES.some(pkg => specifier === pkg || specifier.startsWith(`${pkg}/`))) return true
  if (isRemoteComposition(resolved, specifier)) return true
  // A bare specifier is an npm package/subpath, never a `src/**` owner: the
  // package-face rules above are the whole contract for it.
  if (!specifier.startsWith('.')) return false
  if (resolved.startsWith('domain/transcript/')) return false
  if (meta.typeOnly === true && DOMAIN_TRANSCRIPT_TYPE_ONLY_EDGES.has(resolved)) return false
  return true
}

/** The TS7 transcript semantic-authority subtree, owned by the specific
 * `domain-transcript-imports-backend-mechanics` rule instead of the generic
 * `domain-imports-*` / Direct rules (the same single-owner carve-out the Remote
 * rule uses for `app/remote/**`). */
export function isDomainTranscriptSubtree(srcRel) {
  return srcRel.startsWith('domain/transcript/')
}

/**
 * Phase 1A/1B: the 20 hosted overlay / picker / workspace-viewer modules that
 * move COMPLETELY out of `src/tui-app.ts` into `src/tui/surface/**`. Their
 * state and rendering are owned by the hosted overlay/workspace hosts, so the
 * composition root composes the hosts and never imports these targets again.
 * The set is exact (no name prefixes): modules deliberately retained for later
 * phases (`tui/panels/approval-dialog.ts`,
 * `tui/panels/task-quick-accessory.ts`, `tui/panels/history-panel.ts`,
 * `tui/queue/dock-queue.ts`, `tui/worktree/dock-worktree.ts`,
 * `tui/timeline/format.ts`) stay importable.
 */
export const TUI_APP_HOSTED_OVERLAY_TARGETS = new Set([
  'tui/pickers/searchable-picker.ts',
  'tui/pickers/picker-adapters.ts',
  'tui/pickers/team-disable-confirmation.ts',
  'tui/hub/session-hub-overlay.ts',
  'tui/auto-resume/overlay.ts',
  'tui/commands/action-cards.ts',
  'tui/deliverables/delivered-files-panel.ts',
  'tui/deliverables/overlay-size.ts',
  'tui/queue/queue-panel.ts',
  'tui/queue/queue-inspector-panel.ts',
  'tui/worktree/worktree-panel.ts',
  'tui/timeline/timeline-panel.ts',
  'tui/interaction/exit-choice.ts',
  'tui/panels/job-inspector-panel.ts',
  'tui/panels/output-viewer-panel.ts',
  'tui/panels/session-workspace-panel.ts',
  'tui/panels/settings-workspace-panel.ts',
  'tui/schedule/workspace-panel.ts',
  'tui/components/media/image-workspace.ts',
  'tui/components/media/svg-viewer.ts',
])

/**
 * Phases 2A + 2B + 2C: the seventeen transcript renderer/projection/search
 * modules whose TuiApp usage moved completely into
 * `src/tui/surface/transcript/**`. Once a module has zero residual facade
 * imports, `src/tui-app.ts` must reach its behavior through the composed
 * `TranscriptMessageRenderer`, `TranscriptToolBodyRenderer`,
 * `TranscriptProjectionController`, `TranscriptDisclosureStore` and
 * `TranscriptSearchController`; a direct static, type-only or literal-dynamic
 * edge would silently re-couple the facade to the migrated mechanics. The set
 * is exact (no name prefixes): modules deliberately retained for later phases
 * (`tui/components/transcript/local-shell-card.ts`,
 * `tui/components/transcript/pending-context.ts`,
 * `tui/app/search-reveal-helpers.ts`) stay importable.
 */
export const TUI_APP_TRANSCRIPT_RENDERER_TARGETS = new Set([
  'tui/components/media/svg-thumbnail.ts',
  'tui/components/media/file-attachment.ts',
  'tui/components/transcript/diff.ts',
  'tui/components/transcript/chart-body.ts',
  'tui/components/transcript/visual-assistant-body.ts',
  'tui/components/transcript/compact-text-preview.ts',
  // Phase 2B: disclosure / projection / viewport owners.
  'tui/components/media/image-thumbnail.ts',
  'tui/timeline/receipt-presentation.ts',
  'tui/diagnostics/transcript-render-profile.ts',
  'tui/components/transcript/compact-work.ts',
  'tui/components/transcript/focus-activity.ts',
  'tui/components/transcript/context-cluster.ts',
  // Phase 2C: transcript search interaction / presentation / proof owners.
  'tui/interaction/transcript-search.ts',
  'tui/components/transcript/search-presentation.ts',
  'tui/components/transcript/search-viewport.ts',
  'tui/components/transcript/assistant-markdown-source-proof.ts',
  'tui/app/search-snippet.ts',
])

/**
 * The per-file static dependency-direction rules. `applies` decides whether the
 * rule governs the importing file; `forbids` decides whether the import target
 * (or module specifier for package imports) violates it.
 */
export const ARCHITECTURE_RULES = [
  {
    id: 'runtime-imports-app',
    message: 'src/runtime/** must not import src/app/** (application layer depends on runtime, never the reverse)',
    applies: (srcRel) => srcRel.startsWith('runtime/') && !isRuntimeProcessSubtree(srcRel),
    forbids: (resolved) => resolved.startsWith('app/'),
  },
  {
    id: 'runtime-imports-tui',
    message: 'src/runtime/** must not import src/tui/** (the semantic/adaptor layer never depends on terminal presentation)',
    applies: (srcRel) => srcRel.startsWith('runtime/') && !isRuntimeProcessSubtree(srcRel),
    forbids: (resolved) => resolved.startsWith('tui/'),
  },
  {
    // TS8-B closes the locality direction for the Client-local capability:
    // `src/client/**` is the INNER platform layer, exactly like `app/` and
    // `tui/`, and the Host semantic/adaptor layer must never depend on it. A
    // runtime adapter reaching a Client capability means the fact was
    // misclassified (or the dependency inverted) and must be split, never
    // allowlisted.
    id: 'runtime-imports-client',
    message:
      'src/runtime/** must not import src/client/** (Client-local platform capability is the inner layer; '
      + 'the Host semantic/adaptor layer never depends on it)',
    applies: (srcRel) => srcRel.startsWith('runtime/') && !isRuntimeProcessSubtree(srcRel),
    forbids: (resolved) => resolved.startsWith('client/'),
    // A literal VALUE dynamic import reaches the same Client module as a
    // static one; without this opt-in `await import('.../client/...')` would
    // be an equivalent spelling that silently enters the layer later with a
    // green gate (the same escape hatch `app-imports-tui` already closes).
    checksValueDynamicImport: true,
  },
  {
    // TS3 creates the first canonical `src/domain/**` subtree (the
    // transport/UI-neutral status model). The layer is neutral by contract:
    // application ownership, terminal presentation and experimental Remote
    // composition are all off limits. The existing Direct-import rule already
    // covers `app/direct/**` / `runtime/direct/**` for these files, so no
    // duplicate Direct rule is added here.
    id: 'domain-imports-app',
    message: 'src/domain/** must not import src/app/** (the neutral domain layer never depends on application ownership)',
    // `domain/transcript/**` is owned by the TS7 rule below (single owner for
    // its static AND literal-dynamic edges); `app/remote/**` outside that
    // subtree is reported by the more specific Remote rule, so each violation
    // has exactly one owning rule id.
    applies: (srcRel) => srcRel.startsWith('domain/') && !isDomainTranscriptSubtree(srcRel),
    forbids: (resolved) => resolved.startsWith('app/') && !resolved.startsWith('app/remote/'),
  },
  {
    id: 'domain-imports-tui',
    message: 'src/domain/** must not import src/tui/** (the neutral domain layer never depends on terminal presentation)',
    applies: (srcRel) => srcRel.startsWith('domain/') && !isDomainTranscriptSubtree(srcRel),
    forbids: (resolved) => resolved.startsWith('tui/'),
  },
  {
    id: 'domain-imports-remote-composition',
    message: 'src/domain/** must not import experimental Remote composition (domain primitives stay transport-neutral)',
    applies: (srcRel) => srcRel.startsWith('domain/') && !isDomainTranscriptSubtree(srcRel),
    forbids: (resolved, specifier) => isRemoteComposition(resolved, specifier),
  },
  {
    // TS8-A creates the canonical `src/client/**` capability layer (the
    // Client-local, non-TUI platform capability). It is the INNER layer: the
    // neutral domain never depends on it, exactly like it never depends on
    // app/ or tui/. `domain/transcript/**` keeps its own closed-world rule.
    id: 'domain-imports-client',
    message:
      'src/domain/** must not import src/client/** (the neutral domain layer never depends on '
      + 'Client-local platform capability)',
    applies: (srcRel) => srcRel.startsWith('domain/') && !isDomainTranscriptSubtree(srcRel),
    forbids: (resolved) => resolved.startsWith('client/'),
  },
  {
    // TS8-A makes the Client-local capability an explicit layer: Client-local
    // state never owns Host business authority and never reaches into the
    // Host transport/composition. `runtime/direct/**` is already closed by the
    // Direct rule below; this rule closes the Remote side.
    id: 'client-imports-remote-composition',
    message:
      'src/client/** is Client-local platform capability and must not import experimental Remote composition '
      + '(Client-local state never depends on the Host transport)',
    applies: (srcRel) => srcRel.startsWith('client/'),
    forbids: (resolved, specifier) => isRemoteComposition(resolved, specifier),
  },
  {
    id: 'direct-import-outside-composition',
    message:
      'only src/index.ts, src/app/bootstrap.ts, src/app/direct/** and src/runtime/** may import '
      + 'src/app/direct/** or src/runtime/direct/** (non-Direct app owners and presentation consume ports/Backend/callbacks)',
    applies: (srcRel) => !isDirectCompositionFile(srcRel) && !isDomainTranscriptSubtree(srcRel),
    forbids: (resolved) => resolved.startsWith('app/direct/') || resolved.startsWith('runtime/direct/'),
  },
  {
    // TS2 fixes the composition zone's INTERNAL direction (plan §7.2/§54). The
    // three contracts below are deliberately separate rules, so "the entry may
    // import the facade but not its implementation helpers" and "a helper may
    // import siblings but never the facade" are each their own mechanical
    // invariant instead of one blanket exemption of index.ts + the whole zone
    // (which would let `index.ts -> app/bootstrap/lifecycle.ts` and
    // `app/bootstrap/lifecycle.ts -> app/bootstrap.ts` through).
    //
    // Contract 1: the package entry uses the FACADE only.
    id: 'entry-imports-bootstrap-helper',
    message:
      'src/index.ts may import the app/bootstrap.ts facade only — the src/app/bootstrap/** helpers are '
      + 'implementation, never the package entry (index -> facade -> helpers)',
    applies: (srcRel) => srcRel === 'index.ts',
    forbids: (resolved) => resolved.startsWith('app/bootstrap/'),
  },
  {
    // Contract 2: a helper never imports the facade. `bootstrap.ts -> helper`
    // and `helper -> sibling helper` are both legal; the reverse edge is the
    // value cycle the frozen direction forbids.
    id: 'helper-imports-bootstrap-facade',
    message:
      'a src/app/bootstrap/** composition helper must not import the app/bootstrap.ts facade — the facade '
      + 'imports helpers, never the reverse (a facade<->helper value cycle)',
    applies: (srcRel) => srcRel.startsWith('app/bootstrap/'),
    forbids: (resolved) => resolved === 'app/bootstrap.ts',
  },
  {
    // Contract 3: everyone else stays outside the zone entirely. The forbidden
    // target is the WHOLE composition zone, not one path: a helper module that
    // owns wiring is still composition, so an application owner importing
    // `app/bootstrap/lifecycle.ts` inverts the dependency exactly like importing
    // the facade.
    id: 'owner-imports-bootstrap',
    message:
      'application owners must not import the src/app/bootstrap.ts facade or the src/app/bootstrap/** '
      + 'composition-helper zone (index -> facade -> helpers -> owners)',
    applies: (srcRel) => srcRel !== 'index.ts' && !isBootstrapCompositionFile(srcRel),
    forbids: (resolved) => isBootstrapCompositionFile(resolved),
  },
  {
    // B2-S: the ONE split-Client process-composition lazy edge. Static imports
    // of the bootstrap facade/helpers remain forbidden for every owner by
    // `owner-imports-bootstrap`; this rule is the ONLY exception, and it admits
    // exactly one value dynamic import of the facade from the single process
    // entry. `findProcessCompositionEdgeViolations` proves the target set,
    // the owner identity, the single-expression budget and the
    // PluginPackages-first ordering.
    id: 'owner-dynamic-imports-bootstrap',
    message:
      'only app/remote-process/local-client-entry.ts may lazily import app/bootstrap.ts — every other '
      + 'owner must not reach the composition facade or its helper zone dynamically either',
    applies: (srcRel) => srcRel !== 'index.ts' && !isBootstrapCompositionFile(srcRel),
    forbids: (resolved, specifier, meta) => meta?.dynamic === true
      && isBootstrapCompositionFile(resolved)
      && !(
        meta?.rel === PROCESS_COMPOSITION_BOOTSTRAP_ENTRY
        && resolved === PROCESS_COMPOSITION_BOOTSTRAP_TARGET
      ),
    checksValueDynamicImport: true,
  },
  {
    // TS4: the TUI implementation layer (`src/tui/**`) may be selected only by
    // the composition zone. Application owners consume semantic contracts and
    // injected narrow factories (`app/surface/plugin-manager-runtime` takes a
    // panel FACTORY, never the panel module), so a concrete TUI import from an
    // app owner is an inverted dependency. `src/app/bootstrap.ts` and
    // `src/app/bootstrap/**` are exempt because wiring the concrete Client/TUI
    // implementation is exactly what the composition zone does.
    id: 'app-imports-tui',
    message:
      'src/app/** outside the bootstrap composition zone must not import src/tui/** (app owners consume '
      + 'semantic contracts / injected factories; the composition zone selects concrete TUI implementations)',
    applies: (srcRel) => srcRel.startsWith('app/') && !isBootstrapCompositionFile(srcRel),
    forbids: (resolved) => resolved.startsWith('tui/'),
    // A literal VALUE dynamic import (`await import('.../tui/...')`) reaches the
    // same concrete module as a static one, and `parseImportSpecifiers()` (the
    // list every other rule consumes) does not see it — it is parsed by
    // `parseValueDynamicImports()`. Without this flag the lock would have an
    // escape hatch. Only rules that opt in are evaluated against dynamic
    // imports, because the sanctioned Remote lazy edge
    // (`runtime/backend-loader.ts` -> `app/remote/runtime.ts`) must stay a
    // dynamic, runtime-selected edge and would be re-classified by the generic
    // runtime/app rules if they were applied to dynamic imports wholesale.
    checksValueDynamicImport: true,
  },
  {
    // TS1 broadens the v1 command-layer rule to the whole long-lived TUI layer
    // (`src/tui/**`). `src/commands.ts` stays in scope as the TUI command
    // layer's transitional facade/coordinator: it owns the dynamic skill
    // wrappers and the catalog coordinator for the same definitions, so it
    // consumes the same semantic/application-facing contracts. This is strictly
    // stronger than the plan's `tui/**` scope, with no allowlist.
    id: 'tui-imports-remote-composition',
    message:
      'src/tui/** (and the src/commands.ts command-layer facade) must not import experimental Remote composition '
      + '(terminal presentation consumes semantic/application-facing contracts only)',
    applies: (srcRel) => srcRel.startsWith('tui/') || srcRel === 'commands.ts',
    forbids: (resolved, specifier) => isRemoteComposition(resolved, specifier),
  },
  {
    // Phase 0A: the `src/tui/surface/**` presentation subtree consumes
    // TUI-layer mechanics and semantic/application contracts through narrow
    // imports; it must never reach back into the `src/tui-app.ts` composition
    // root. A surface that needs app state/behavior receives an injected
    // contract instead of importing the root, so the direction stays
    // `tui-app -> tui/surface -> tui/interaction|...`. Every spelling counts:
    // static import/re-export, type-only import, `import('...').T` type query,
    // `import x = require(...)`, and a literal value dynamic import (opted in
    // below so `await import('../../tui-app.ts')` cannot bypass the lock).
    id: 'tui-surface-imports-tui-app',
    message:
      'src/tui/surface/** must not import the src/tui-app.ts composition root '
      + '(surfaces consume injected contracts and TUI/semantic modules; tui-app composes surfaces)',
    applies: (srcRel) => srcRel.startsWith('tui/surface/'),
    forbids: (resolved) => resolved === 'tui-app.ts',
    checksValueDynamicImport: true,
  },
  {
    // TS6: `src/tui/transcript/**` is the backend-neutral transcript
    // presentation core consumed by BOTH the current PiTui mechanics and a
    // future TSP mechanics. It must stay blind to concrete renderer chrome —
    // the direction is `PiTui mechanics -> tui/transcript -> semantic
    // transcript facts`, never the reverse. A core module needing theme, icons,
    // width/component mechanics, TuiApp or the renderer registry means the
    // helper was misclassified and must be split into `tui/components/**`,
    // not allowlisted here.
    id: 'tui-transcript-imports-renderer-mechanics',
    message:
      'src/tui/transcript/** is the backend-neutral transcript presentation core: it must not import PiTui, Tern, '
      + 'TuiApp, theme/icons, the renderer registry or another concrete TUI mechanics module (split the helper instead of allowlisting it)',
    applies: (srcRel) => srcRel.startsWith('tui/transcript/'),
    forbids: (resolved, specifier) => isTranscriptRendererMechanics(resolved, specifier),
    // A literal `await import('...')` reaches the same module as a static
    // import; a rule that only consumed `parseImportSpecifiers()` would leave
    // an escape hatch for both the relative component target and the bare
    // package specifier. `checksBareDynamicImport` is therefore opted into here
    // (and by the TS8-F `runtime-process-imports-dsh-implementation` rule, whose
    // bare target is a DSH implementation package): the older rules keep their
    // exact baseline scope, where a non-relative dynamic specifier was never
    // resolved into a target.
    checksValueDynamicImport: true,
    checksBareDynamicImport: true,
  },
  {
    // TS7: `src/domain/transcript/**` is the ONE transcript semantic/lifecycle
    // authority (the fold, classification, Context form/provenance, Workflow
    // projection, search corpus, grouping and window semantics). It is
    // transport- and UI-neutral by contract: the direction is
    // `PiTui mechanics -> tui/transcript -> domain/transcript`, so a domain
    // module reaching a renderer/backend owner means the fact was misclassified
    // and must be split, never allowlisted. The rule is CLOSED-WORLD (see
    // `isDomainTranscriptBackendMechanics`): only domain siblings and the two
    // TYPE-ONLY compatibility edges are admitted. It also carries the
    // type-only discriminator, so a value import can never ride along on a
    // type-only allowance.
    id: 'domain-transcript-imports-backend-mechanics',
    message:
      'src/domain/transcript/** is the transport/UI-neutral transcript semantic authority: it may import only its domain '
      + 'siblings, the canonical TYPE-ONLY edges (domain/display/icons.ts, runtime/assistant-stream-port.ts) and official DSH semantic packages — every other edge '
      + '(tui/**, app/**, runtime/direct|remote, commands.ts, transcript.ts, any transitional/legacy root, PiTui, Tern, …) must be split instead',
    applies: (srcRel) => isDomainTranscriptSubtree(srcRel),
    forbids: (resolved, specifier, meta) => isDomainTranscriptBackendMechanics(resolved, specifier, meta),
    checksValueDynamicImport: true,
    checksBareDynamicImport: true,
  },
  {
    // TS8-E (plan §21 #5): the Stable extension PUBLIC declaration sources are
    // the published plugin face. A public type must be nameable without the
    // project's TUI implementation, so these sources never import `tui/**` or
    // the `tui-app.ts` facade. This is a PUBLIC-source rule only: the concrete
    // registries under `extension/internal/**` keep their reviewed key-policy
    // (`tui/keybindings/**`) and terminal-rendering (`tui/theme/runtime.ts`)
    // adapter edges, which this rule deliberately does not govern.
    id: 'extension-public-declaration-imports-tui',
    message:
      'the Stable extension public declaration sources (src/extensions.ts and extension/public-types|advanced-types|unstable-types.ts, '
      + 'their public entries) must not import project TUI implementation types (tui/**, tui-app.ts) — a public plugin contract stays free of terminal mechanics',
    applies: (srcRel) => EXTENSION_PUBLIC_DECLARATION_SOURCES.has(srcRel),
    forbids: (resolved) => resolved.startsWith('tui/') || resolved === 'tui-app.ts',
    checksValueDynamicImport: true,
  },
  {
    // TS8-F creates the constrained `src/runtime/process/**` layer (process
    // lifecycle/failure/diagnostics primitives). It is the innermost runtime
    // layer: application ownership, terminal presentation, the Client-local
    // capability and the Direct/Remote transport adapters are all off limits.
    // A process primitive that needs one of them means the fact was
    // misclassified and must be split, never allowlisted. The generic
    // `runtime-imports-app|tui|client` rules carve this subtree out so the
    // runtime-layer direction has one coherent rule id here; independent
    // contracts (bootstrap composition, the Remote lazy boundary) can still
    // report the same file separately.
    id: 'runtime-process-imports-inner-layers',
    message:
      'src/runtime/process/** is the low-level process-lifetime layer: it must not import application ownership (app/**), '
      + 'terminal presentation (tui/**), Client-local capability (client/**) or the Direct/Remote transport adapters '
      + '(runtime/direct/**, runtime/remote/**)',
    applies: (srcRel) => isRuntimeProcessSubtree(srcRel),
    forbids: (resolved) => resolved.startsWith('app/')
      || resolved.startsWith('tui/')
      || resolved.startsWith('client/')
      || resolved.startsWith('runtime/direct/')
      || resolved.startsWith('runtime/remote/'),
    checksValueDynamicImport: true,
  },
  {
    // TS8-F: the process layer owns no DSH business/service fact. A FULLY
    // ERASED structural type face (`import type` / `export type`) of an official
    // DSH package is allowed; anything that still loads the module at runtime is
    // not. Under this repo's `verbatimModuleSyntax: true` an inline
    // `import { type X } from '@deepseek-ai/dsh-agent'` emits a runtime
    // side-effect module load, so `typeOnly` (binds-no-value) is NOT sufficient
    // here — the rule uses `moduleTypeOnly` (declaration fully erased).
    id: 'runtime-process-imports-dsh-implementation',
    message:
      'src/runtime/process/** is the low-level process-lifetime layer and must not load a DSH business/service '
      + 'implementation package (@deepseek-ai/dsh-*): only a FULLY ERASED type face (import type / export type) is allowed — '
      + 'an inline-type import still emits a runtime module load under verbatimModuleSyntax, and Node standard library imports stay allowed',
    applies: (srcRel) => isRuntimeProcessSubtree(srcRel),
    forbids: (resolved, specifier, meta) => isDshImplementationPackage(specifier) && meta?.moduleTypeOnly !== true,
    // A literal VALUE dynamic import reaches the same implementation package as
    // a static one; without both opt-ins `await import('@deepseek-ai/dsh-agent')`
    // would be an equivalent spelling that enters the layer with a green gate.
    checksValueDynamicImport: true,
    checksBareDynamicImport: true,
  },
  {
    // Phase 1A/1B: the hosted overlay/picker/workspace state moved out of the
    // facade into `src/tui/surface/**`. Once a module is completely migrated
    // with zero residual facade imports, `src/tui-app.ts` must reach it only
    // through its hosted owner; a direct static, type-only or literal-dynamic
    // edge would silently re-couple the facade to the migrated mechanics. The
    // forbidden targets are exact resolved module paths, so retained modules
    // (approval/task-quick/history/question panels, dock/format owners) stay
    // importable.
    id: 'tui-app-imports-hosted-overlays',
    message:
      'src/tui-app.ts must not import the hosted overlay/workspace modules migrated to src/tui/surface/** '
      + '(compose them through the hosted overlay/workspace hosts instead)',
    applies: (srcRel) => srcRel === 'tui-app.ts',
    forbids: (resolved) => TUI_APP_HOSTED_OVERLAY_TARGETS.has(resolved),
    checksValueDynamicImport: true,
  },
  {
    // Phases 2A + 2B + 2C: the transcript message/tool-body renderers, the
    // disclosure/projection modules, and the search owner moved into
    // `src/tui/surface/transcript/**`. Each migrated module has zero residual
    // facade imports; `src/tui-app.ts` must compose the transcript surface
    // instead of importing its former dependencies directly.
    id: 'tui-app-imports-transcript-renderers',
    message:
      'src/tui-app.ts must not import the transcript renderer modules migrated into src/tui/surface/transcript/** '
      + '(compose the transcript renderers instead)',
    applies: (srcRel) => srcRel === 'tui-app.ts',
    forbids: (resolved) => TUI_APP_TRANSCRIPT_RENDERER_TARGETS.has(resolved),
    checksValueDynamicImport: true,
  },
]

/**
 * The reviewed `runtime/remote/**` -> `runtime/direct/**` edges. Direct is
 * retired, so no edge is approved; the empty set keeps the per-edge gate
 * explicit and fail-closed against a future Direct import.
 */
export const REMOTE_TO_DIRECT_APPROVED_EDGES = new Set()

/**
 * Fail-closed Remote-client -> Direct check (plan §11.4 assertion 7). This is
 * a dedicated check instead of an `ARCHITECTURE_RULES` entry because the
 * exception must be judged on the (importing file, resolved target) PAIR:
 * `direct-import-outside-composition` treats the whole `runtime/**` layer as
 * Direct composition, so `runtime/remote/**` was silently exempt, and a
 * source-file exemption would let the approved bridge import anything under
 * `runtime/direct/**`.
 * @param entries the collected `{ rel, source }` production entries.
 */
export function findRemoteToDirectViolations(entries = collectSourceEntries()) {
  const violations = []
  for (const { rel, source } of entries) {
    if (!rel.startsWith('runtime/remote/')) continue
    const specifiers = [
      ...parseImportSpecifiers(source, rel).map(hit => ({ specifier: hit.specifier, line: hit.line })),
      ...parseValueDynamicImports(source, rel),
    ]
    for (const { specifier, line } of specifiers) {
      const resolved = resolveRelativeImport(rel, specifier)
      if (resolved === undefined) continue
      const target = staticImportCandidates(resolved).find(candidate => candidate.startsWith('runtime/direct/')) ?? resolved
      if (!target.startsWith('runtime/direct/')) continue
      if (REMOTE_TO_DIRECT_APPROVED_EDGES.has(`${rel} -> ${target}`)) continue
      violations.push(`src/${rel}:${line} imports the Direct implementation ${target} — a Remote CLIENT adapter must `
        + 'reach behaviour behind a semantic port; Direct is retired and no runtime/remote -> runtime/direct edge is approved')
    }
  }
  return violations
}

/**
 * The startup static-graph rule (evaluated over reachability, not per file):
 * no module statically reachable from `src/startup.ts` may import experimental
 * Remote composition.
 */
export const STARTUP_REMOTE_COMPOSITION_RULE = {
  id: 'startup-imports-remote-composition',
  message: 'src/startup.ts and its static import graph must not import experimental Remote composition',
  forbids: isRemoteComposition,
}

/**
 * Resolve a relative import specifier against the importing file's src-relative
 * path. Returns `undefined` for non-relative (package / node:) specifiers.
 *
 * A relative specifier may climb out of `src/` and re-enter it through the
 * repository root (`src/tui/surface/foo.ts` -> `../../../src/tui-app.ts`).
 * That is the SAME on-disk module as `../../tui-app.ts`, so both spellings must
 * resolve to the same `src/`-relative target; a lexical-only result would be
 * `../src/tui-app.ts` and silently bypass every dependency rule. A specifier
 * that leaves `src/` and stays outside keeps the lexical result because it
 * never designates a `src/**` module.
 * @param {string} srcRel importing file path relative to `src/`
 * @param {string} specifier raw import specifier
 * @returns {string | undefined}
 */
export function resolveRelativeImport(srcRel, specifier) {
  if (!specifier.startsWith('.')) return undefined
  const resolved = posix.normalize(posix.join(posix.dirname(srcRel), specifier))
  if (resolved === '..' || resolved.startsWith('../')) {
    // Resolve in repository-root coordinates to see whether it re-enters src/.
    const reentered = posix.normalize(posix.join('src', posix.dirname(srcRel), specifier))
    if (reentered.startsWith('src/')) return reentered.slice('src/'.length)
  }
  return resolved
}

/**
 * The TypeScript parser kind for one production source path. `.tsx` must be
 * parsed as TSX, otherwise a legal JSX tree hides its `import('...')` TYPE
 * queries and the dependency rules can be bypassed by the file extension. The
 * `.ts`/`.mts`/`.cts` grammar (generics, angle-bracket assertions) is unchanged.
 * @param {string} rel src-relative path (or a synthetic name; default `module.ts`)
 * @returns {import('typescript').ScriptKind}
 */
export function scriptKindOf(rel = 'module.ts') {
  return rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
}

/**
 * Strip the transparent expression wrappers that do not change WHICH node an
 * expression refers to: parentheses, `as`/`satisfies` casts, the `<T>`
 * assertion and the non-null `!` operator. Every consumer must classify the
 * referenced node, not its spelling — otherwise each wrapper is an equivalent
 * spelling that silently escapes the rule:
 *
 * ```text
 * await import('...')                  plain
 * await import(('...'))                parenthesized (plain JS)
 * await import('...' as string)        as-cast
 * await import('...' satisfies string) satisfies
 * await import(<string>'...')          angle-bracket assertion
 * await import('...'!)                 non-null
 * ```
 *
 * A `${…}` substitution, string concatenation and a non-identifier argument are
 * genuinely dynamic values and stay outside a static dependency gate's scope.
 * @param {import('typescript').Expression} expr the candidate expression
 * @returns {import('typescript').Expression} the innermost wrapped expression
 */
function unwrapExpression(expr) {
  let current = expr
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isSatisfiesExpression(current)
  ) {
    current = current.expression
  }
  return current
}

/**
 * Extract every STATIC import/export-from/import-equals specifier AND every
 * `import('...')` TYPE query (`type T = import('...').T` / `typeof import(...)`)
 * with its 1-based line number and whether it is TYPE-ONLY, via the TypeScript
 * parser (the file kind follows `rel`, so `.tsx` JSX is parsed as TSX). Comments
 * and multi-line `from` clauses are handled correctly; a VALUE dynamic
 * `import('...')` call is intentionally not a static edge.
 *
 * The module-specifier positions handled here are restricted by the language
 * grammar to a string literal token (`import`/`export … from`),
 * a string literal type (`import('...').T` / `typeof import('...')`) or a
 * `require('...')` string argument, so no wrapper can appear in them: both
 * `import(('./a.ts')).T` and `import x = require(('./a.ts'))` are
 * `TS1141 String literal expected` and cannot compile.
 *
 * TWO type-only discriminators travel with each edge, because they answer
 * different questions:
 * - `typeOnly` — the edge binds/types only (no VALUE binding). This is the
 *   historical allowance discriminator (the allowlist and the TS7 type-only
 *   edges use it): `import { type X }` counts, because no value is bound.
 * - `moduleTypeOnly` — the edge is FULLY ERASED at runtime, i.e. the whole
 *   declaration is type-only (`import type {...}` / `export type {...}` /
 *   an `import('...')` type query). Under this repo's
 *   `verbatimModuleSyntax: true` (tsconfig.base.json) an all-inline-type
 *   `import { type X } from 'pkg'` still emits a runtime module load
 *   (`import {} from 'pkg'`), so it is a real runtime edge even though
 *   `typeOnly` is true. A rule whose contract is "must not load this
 *   implementation module" MUST use `moduleTypeOnly`, not `typeOnly`.
 * @param {string} source file contents
 * @param {string} [rel] src-relative path (drives the parser kind)
 * @returns {Array<{ specifier: string, line: number, typeOnly: boolean, moduleTypeOnly: boolean }>}
 */
export function parseImportSpecifiers(source, rel = 'module.ts') {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, false, scriptKindOf(rel))
  const out = []
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const importTypeArgument = (node) => {
    const arg = node.argument
    // The type argument is grammar-restricted to a string literal TYPE: the
    // template-literal and parenthesized spellings are `TS1141 String literal
    // expected` and cannot compile, so no wrapper/literal-kind leniency belongs
    // here (unlike the VALUE dynamic import argument, which is an ordinary
    // expression position and is unwrapped by `unwrapExpression`).
    if (arg === undefined || !ts.isLiteralTypeNode(arg) || !ts.isStringLiteral(arg.literal)) return undefined
    return arg.literal.text
  }
  /** True when an import declaration binds/types only (no default value binding). */
  const isTypeOnlyImport = (node) => {
    const clause = node.importClause
    if (clause === undefined) return false
    if (clause.isTypeOnly) return true
    if (clause.name !== undefined) return false
    const bindings = clause.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) return false
    return bindings.elements.length > 0 && bindings.elements.every(element => element.isTypeOnly)
  }
  /** True when the declaration is FULLY ERASED at runtime: only `import type`
   *  erases the whole import declaration; an all-inline-type `import { type X }`
   *  still emits a runtime side-effect module load under verbatimModuleSyntax. */
  const isModuleTypeOnlyImport = (node) => node.importClause?.isTypeOnly === true
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier
      if (ts.isStringLiteral(spec)) {
        out.push({
          specifier: spec.text,
          line: lineOf(node),
          typeOnly: isTypeOnlyImport(node),
          moduleTypeOnly: isModuleTypeOnlyImport(node),
        })
      }
    } else if (ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier
      if (spec !== undefined && ts.isStringLiteral(spec)) {
        out.push({ specifier: spec.text, line: lineOf(node), typeOnly: node.isTypeOnly, moduleTypeOnly: node.isTypeOnly })
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression
      if (expr !== undefined && ts.isStringLiteral(expr)) {
        // `import x = require('...')` is a runtime require (moduleTypeOnly
        // false); `import type x = require('...')` is FULLY ERASED under
        // verbatimModuleSyntax (no runtime edge), so the strict discriminator
        // reads the declaration's own flag while the historical `typeOnly`
        // stays false as before.
        out.push({ specifier: expr.text, line: lineOf(node), typeOnly: false, moduleTypeOnly: node.isTypeOnly })
      }
    } else if (ts.isImportTypeNode(node)) {
      const spec = importTypeArgument(node)
      if (spec !== undefined) out.push({ specifier: spec, line: lineOf(node), typeOnly: true, moduleTypeOnly: true })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

/**
 * Extract every VALUE dynamic `import('...')` call with its 1-based line
 * number (the form `parseImportSpecifiers` deliberately ignores), where the
 * specifier is STATICALLY KNOWN: a string literal or a template literal with no
 * substitution (`` import(`./x.ts`) ``, which the AST classifies as
 * `NoSubstitutionTemplateLiteral`, NOT `StringLiteral`). Both spellings are
 * equivalent module references, so classifying on `StringLiteral` alone would
 * leave an equivalent spelling out of every consumer of this primitive.
 * A `${…}` substitution is a genuinely dynamic expression and stays outside a
 * static dependency gate's scope, as do static imports, export-from clauses and
 * `import('...')` TYPE queries (all handled by `parseImportSpecifiers`).
 * @param {string} source file contents
 * @param {string} [rel] src-relative path (drives the parser kind; `.tsx` => TSX)
 * @returns {Array<{ specifier: string, line: number }>}
 */
export function parseValueDynamicImports(source, rel = 'module.ts') {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, false, scriptKindOf(rel))
  const out = []
  const visit = (node) => {
    if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length > 0
    ) {
      const argument = unwrapExpression(node.arguments[0])
      if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
        out.push({ specifier: argument.text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

/**
 * Rule: NO `src/**` module may reach `app/remote/**` by a VALUE dynamic import.
 *
 * The retired M3 in-process composition was the only reason a lazy Remote
 * boundary existed. Its last sanctioned owner (`runtime/backend-loader.ts`) is
 * deleted, so there is no legal dynamic edge into `app/remote/**` at all: the
 * real split Client imports the shared Domain/application modules STATICALLY
 * (it owns the Context/transport), and a dynamic edge could only re-introduce a
 * second composition path. Dynamic imports of anything else stay out of scope.
 * @param {Array<{ rel: string, source: string }>} entries
 * @returns {Array<{ file: string, line: number, rule: string, detail: string }>}
 */
export function findRemoteDynamicImportViolations(entries) {
  const violations = []
  for (const { rel, source } of entries) {
    for (const { specifier, line } of parseValueDynamicImports(source, rel)) {
      const resolved = resolveRelativeImport(rel, specifier)
      if (resolved === undefined) continue
      if (!resolved.startsWith('app/remote/')) continue
      violations.push({
        file: rel,
        line,
        rule: 'remote-dynamic-import-owner',
        detail: 'no src module may dynamically import app/remote/** — the retired in-process '
          + `composition boundary is gone; the split Client imports it statically (found ${rel} -> ${specifier})`,
      })
    }
  }
  return violations
}

/**
 * The retired M3 in-process composition symbols. After the M3 retirement they
 * exist ONLY in `test/support/m3-inprocess/**`; a `src/**` identifier with one
 * of these names would mean a new production consumer appeared.
 */
export const RETIRED_M3_COMPOSITION_SYMBOLS = Object.freeze([
  'createExperimentalRemoteRuntime',
  'createRemoteHostRuntime',
  'createRemoteClientRuntime',
  'createRemoteApplicationRuntime',
  'loadExperimentalRemoteRuntime',
  'loadRemoteApplicationRuntime',
])

/**
 * Rule: the production graph must never import a `test/**` module, and must
 * never name a retired M3 in-process composition symbol.
 *
 * The retired composition is a TEST-ONLY carrier (`test/support/m3-inprocess/`)
 * precisely because `src/**` must not reach it: importing it would re-create a
 * second Host/Client/Gateway composition path that the split Client does not
 * own. The symbol scan is an AST identifier walk, so comments and documentation
 * are free to describe the retirement.
 */
export function findRetiredM3CompositionViolations(entries) {
  const violations = []
  for (const { rel, source } of entries) {
    let sourceFile
    try {
      sourceFile = ts.createSourceFile(rel, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS)
    } catch {
      continue
    }
    const report = (node, rule, detail) => {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
      violations.push({ file: rel, line: line + 1, rule, detail })
    }
    const checkSpecifier = (node, specifier) => {
      const resolved = resolveRelativeImport(rel, specifier)
      if (resolved === undefined || !resolved.startsWith('test/')) return
      report(node, 'src-imports-test-support',
        `src/** must never import test/** (${specifier}); the M3 carrier is test-only`)
    }
    /**
     * A module specifier in ANY spelling TypeScript can load: a string literal,
     * or a template literal with no substitution (`` import(`./x.ts`) ``). A
     * substituted template is not a static edge and is reported separately by
     * the loader rules, never silently trusted.
     */
    const specifierText = (node) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
      ? node.text
      : undefined
    const CALLEE_LOADERS = new Set(['require', 'import'])
    const visit = (node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        && node.moduleSpecifier !== undefined) {
        const specifier = specifierText(node.moduleSpecifier)
        if (specifier !== undefined) checkSpecifier(node, specifier)
      } else if (ts.isCallExpression(node) && node.arguments.length > 0
        && (node.expression.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(node.expression) && CALLEE_LOADERS.has(node.expression.text)))) {
        const specifier = specifierText(node.arguments[0])
        if (specifier !== undefined) checkSpecifier(node, specifier)
      } else if (ts.isIdentifier(node) && RETIRED_M3_COMPOSITION_SYMBOLS.includes(node.text)) {
        const parent = node.parent
        // A DECLARATION names the symbol without referencing the retired
        // carrier: an object-literal key, an interface member, a method or a
        // parameter. Everything else is a reference — including a MEMBER ACCESS
        // (`x.createRemoteApplicationRuntime`) and an aliased destructure.
        const isDeclarationName = (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)
          || ts.isPropertySignature(parent) || ts.isMethodSignature(parent)
          || ts.isPropertyDeclaration(parent) || ts.isParameter(parent)
          || ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent))
          && parent.name === node
        if (!isDeclarationName) {
          report(node, 'retired-m3-composition',
            `src/** must not reference the retired M3 in-process composition symbol "${node.text}"`)
        }
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)
        && RETIRED_M3_COMPOSITION_SYMBOLS.includes(node.argumentExpression.text)) {
        // `factory['createRemoteApplicationRuntime']` is the same reference with
        // the identifier hidden from the AST walk.
        report(node, 'retired-m3-composition',
          `src/** must not reference the retired M3 in-process composition symbol "${node.argumentExpression.text}"`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  return violations
}

/** The 0-based character offset at which a 1-based source line starts. */
function lineOffset(source, line) {
  let offset = 0
  for (let index = 1; index < line; index += 1) {
    const next = source.indexOf('\n', offset)
    if (next < 0) return source.length
    offset = next + 1
  }
  return offset
}

/**
 * Rule: the split-Client process composition edge into `app/bootstrap.ts` is
 * EXACTLY ONE lazy dynamic import, owned by
 * {@link PROCESS_COMPOSITION_BOOTSTRAP_ENTRY}, and it appears in source order
 * AFTER the official `PluginPackages` mount. It admits no other owner, no
 * other bootstrap target (the facade only), no second expression, and no
 * pre-resolution import. A missing edge also fails closed: the surface
 * composition must not silently lose its only runner mount.
 * @param {Array<{ rel: string, source: string }>} entries
 * @returns {Array<{ file: string, line: number, rule: string, detail: string }>}
 */
export function findProcessCompositionEdgeViolations(entries) {
  const known = new Set(entries.map(entry => entry.rel))
  const violations = []
  const edges = []
  for (const { rel, source } of entries) {
    for (const { specifier, line } of parseValueDynamicImports(source, rel)) {
      const resolved = resolveRelativeImport(rel, specifier)
      if (resolved === undefined) continue
      const target = staticImportCandidates(resolved).find(candidate => known.has(candidate)) ?? resolved
      if (target !== PROCESS_COMPOSITION_BOOTSTRAP_TARGET) continue
      edges.push({ rel, line, specifier, source })
    }
  }
  const entryEdges = edges.filter(edge => edge.rel === PROCESS_COMPOSITION_BOOTSTRAP_ENTRY)
  for (const edge of edges) {
    if (edge.rel === PROCESS_COMPOSITION_BOOTSTRAP_ENTRY) continue
    violations.push({
      file: edge.rel,
      line: edge.line,
      rule: 'process-composition-bootstrap-edge',
      detail: `only ${PROCESS_COMPOSITION_BOOTSTRAP_ENTRY} may lazily import ${PROCESS_COMPOSITION_BOOTSTRAP_TARGET} `
        + `(found ${edge.rel} -> ${edge.specifier})`,
    })
  }
  if (entryEdges.length !== 1) {
    violations.push({
      file: PROCESS_COMPOSITION_BOOTSTRAP_ENTRY,
      line: entryEdges[1]?.line ?? 1,
      rule: 'process-composition-bootstrap-edge',
      detail: `${PROCESS_COMPOSITION_BOOTSTRAP_ENTRY} must carry exactly ONE lazy dynamic import of `
        + `${PROCESS_COMPOSITION_BOOTSTRAP_TARGET} (found ${entryEdges.length})`,
    })
  }
  const sanctioned = entryEdges[0]
  if (sanctioned !== undefined) {
    const pluginPackages = sanctioned.source.indexOf('PluginPackages')
    if (pluginPackages < 0) {
      violations.push({
        file: sanctioned.rel,
        line: sanctioned.line,
        rule: 'process-composition-bootstrap-edge',
        detail: 'the lazy bootstrap import must follow the official PluginPackages resolution mount',
      })
    } else if (lineOffset(sanctioned.source, sanctioned.line) < pluginPackages) {
      violations.push({
        file: sanctioned.rel,
        line: sanctioned.line,
        rule: 'process-composition-bootstrap-edge',
        detail: 'the lazy bootstrap import must execute AFTER PluginPackages is mounted (official resolution first)',
      })
    }
  }
  return violations
}

/**
 * Names constructed via `new Direct<...>(...)` in `source` (AST-based: comments
 * never match, and parenthesized / `as`-cast / non-null constructor references
 * are unwrapped). Alias or factory indirection cannot be resolved statically and
 * is out of scope.
 * @param {string} source file contents
 * @param {string} [rel] src-relative path (drives the parser kind; `.tsx` => TSX)
 */
export function findDirectAdapterConstructions(source, rel = 'module.ts') {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, false, scriptKindOf(rel))
  const out = []
  const visit = (node) => {
    if (ts.isNewExpression(node)) {
      const expr = unwrapExpression(node.expression)
      if (ts.isIdentifier(expr) && /^Direct[A-Za-z0-9_]*$/u.test(expr.text)) {
        out.push({ name: expr.text, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

/**
 * Every source file under `dir` whose extension is in `extensions`, enumerated
 * RECURSIVELY, as `dir`-relative POSIX paths, deterministically sorted.
 * `node_modules`/`dist` are skipped.
 *
 * This is the ONE recursive enumeration the zone scanners share. A scanner that
 * read only one directory level would let a NESTED `src/app/bootstrap/**` module
 * escape the composition-zone string/handler/bag/keybinding locks while the
 * architecture gate (which treats the directory as the zone) still accepts it
 * (TS2 §7/§18/§20/§21: the zone is the whole subtree).
 * @param {string} dir directory to walk
 * @param {string[]} [extensions] extensions to include (default: the production set)
 * @returns {string[]}
 */
export function listSourceFilesUnder(dir, extensions = SOURCE_EXTENSIONS) {
  const out = []
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue
        walk(p)
      } else if (extensions.some(extension => entry.name.endsWith(extension))) {
        out.push(relative(dir, p).split('\\').join('/'))
      }
    }
  }
  walk(dir)
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Read every TypeScript source under `dir` as a `{ rel, source }` entry (recursive). */
export function collectSourceEntries(dir = SRC) {
  return listSourceFilesUnder(dir).map(rel => ({ rel, source: readFileSync(join(dir, rel), 'utf8') }))
}

/**
 * Candidate on-disk files for one resolved specifier, following NodeNext's
 * emitted-extension substitution exactly: `.js` -> `.ts` / `.d.ts`, `.mjs` ->
 * `.mts` / `.d.mts`, `.cjs` -> `.cts` / `.d.cts`. This repo writes explicit
 * `.ts` specifiers; the mapping is the safety net for the equally legal NodeNext
 * spelling.
 * @param {string} resolved src-relative resolved specifier
 * @returns {string[]}
 */
export function staticImportCandidates(resolved) {
  if (resolved.endsWith('.ts') || resolved.endsWith('.tsx') || resolved.endsWith('.mts') || resolved.endsWith('.cts')) return [resolved]
  // TypeScript NodeNext emitted-extension substitution, verified against
  // `ts.resolveModuleName`:
  //   `.js`  -> `.ts`, `.tsx`, `.d.ts`
  //   `.jsx` -> `.tsx`, `.ts`, `.d.ts`
  if (resolved.endsWith('.js')) {
    const stem = resolved.slice(0, -3)
    return [`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`, resolved]
  }
  if (resolved.endsWith('.jsx')) {
    const stem = resolved.slice(0, -4)
    return [`${stem}.tsx`, `${stem}.ts`, `${stem}.d.ts`, resolved]
  }
  if (resolved.endsWith('.mjs')) {
    const stem = resolved.slice(0, -4)
    return [`${stem}.mts`, `${stem}.d.mts`, resolved]
  }
  if (resolved.endsWith('.cjs')) {
    const stem = resolved.slice(0, -4)
    return [`${stem}.cts`, `${stem}.d.cts`, resolved]
  }
  return [
    `${resolved}.ts`,
    `${resolved}.tsx`,
    `${resolved}.mts`,
    `${resolved}.cts`,
    `${resolved}.d.ts`,
    `${resolved}.d.mts`,
    `${resolved}.d.cts`,
    `${resolved}/index.ts`,
    `${resolved}/index.tsx`,
    `${resolved}/index.d.ts`,
  ]
}

/**
 * Static edges between scanned files: `rel -> Set<rel>`. Extension-less
 * specifiers and NodeNext emitted-extension spellings are resolved against the
 * scanned file set.
 * @param {Array<{ rel: string, source: string }>} entries
 * @returns {Map<string, Set<string>>}
 */
export function buildStaticEdges(entries) {
  const known = new Set(entries.map(entry => entry.rel))
  const edges = new Map()
  for (const { rel, source } of entries) {
    const targets = new Set()
    for (const { specifier } of parseImportSpecifiers(source, rel)) {
      const resolved = resolveRelativeImport(rel, specifier)
      if (resolved === undefined) continue
      const hit = staticImportCandidates(resolved).find(candidate => known.has(candidate))
      if (hit !== undefined) targets.add(hit)
    }
    edges.set(rel, targets)
  }
  return edges
}

/** Breadth-first reachable set (including the root) with the path that reached each node. */
function reachableFrom(root, edges) {
  const paths = new Map([[root, [root]]])
  const queue = [root]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const next of edges.get(current) ?? []) {
      if (paths.has(next)) continue
      paths.set(next, [...paths.get(current), next])
      queue.push(next)
    }
  }
  return paths
}

/**
 * Find every architecture-boundary violation in `entries`.
 * @param {Array<{ rel: string, source: string }>} entries
 * @param {{ allowlist?: string[] }} [options]
 * @returns {Array<{ file: string, line: number, rule: string, detail: string }>}
 */
export function findViolations(entries, options = {}) {
  const allowlist = new Set(options.allowlist ?? ARCHITECTURE_ALLOWLIST)
  const known = new Set(entries.map(entry => entry.rel))
  const violations = [
    ...findRemoteDynamicImportViolations(entries),
    ...findRetiredM3CompositionViolations(entries),
    // The split-Client edge assertion only runs when the production entry is
    // part of the scanned tree; synthetic rule fixtures that merely include an
    // `app/bootstrap.ts` target must not fail for a missing process entry.
    // `main()` asserts the entry's presence against the real tree.
    ...known.has(PROCESS_COMPOSITION_BOOTSTRAP_ENTRY) ? findProcessCompositionEdgeViolations(entries) : [],
  ]
  const imports = new Map()
  const sourceByRel = new Map()
  for (const { rel, source } of entries) {
    imports.set(rel, parseImportSpecifiers(source, rel))
    sourceByRel.set(rel, source)
  }

  for (const { rel } of entries) {
    for (const { specifier, line, typeOnly, moduleTypeOnly } of imports.get(rel)) {
      // Canonicalize to the REAL on-disk source target from the scanned set, so
      // every legal NodeNext spelling of the same module (`../bootstrap.ts`,
      // `../bootstrap.js`, `../bootstrap`) is evaluated identically by
      // ARCHITECTURE_RULES and cannot bypass a rule through its emitted
      // extension. A non-relative specifier keeps its bare text; a relative
      // specifier with no on-disk candidate keeps its resolved src-relative path.
      const relative = resolveRelativeImport(rel, specifier)
      const target = relative === undefined
        ? specifier
        : staticImportCandidates(relative).find(candidate => known.has(candidate)) ?? relative
      for (const rule of ARCHITECTURE_RULES) {
        if (!rule.applies(rel)) continue
        // The edge kind travels with the resolved target so a rule can draw a
        // TYPE-ONLY line (e.g. the TS7 domain's `domain/display/icons.ts` /
        // `assistant-stream-port.ts` allowances) instead of allowlisting the
        // target wholesale for value imports too. `typeOnly` answers "binds no
        // value" (the historical allowance discriminator); `moduleTypeOnly`
        // answers "the whole declaration is erased at runtime" and is the one a
        // rule must use to forbid a runtime module load under verbatimModuleSyntax.
        if (!rule.forbids(target, specifier, { typeOnly, moduleTypeOnly })) continue
        // An allowlist entry excuses ONLY a type-only import of that target.
        if (typeOnly && allowlist.has(`${rel}:${target}`)) continue
        violations.push({ file: rel, line, rule: rule.id, detail: `${rule.message} (${specifier})` })
      }
    }
    // A literal VALUE dynamic import never reaches `parseImportSpecifiers()`, so
    // a rule that only consumes that list would be bypassed by
    // `await import('.../tui/...')`. Rules that opt in are evaluated against
    // `parseValueDynamicImports()` too, with the same canonicalized target: a
    // relative specifier canonicalizes to its on-disk target, a bare package
    // specifier keeps its bare text (the same convention the static loop uses).
    // A rule sees a BARE specifier only when it opts into
    // `checksBareDynamicImport`: the older rules must keep their exact baseline
    // scope, where a non-relative dynamic specifier was never a target (a bare
    // `tui/widget` is an npm package/subpath, not `src/tui/**`).
    for (const rule of ARCHITECTURE_RULES) {
      if (rule.checksValueDynamicImport !== true) continue
      if (!rule.applies(rel)) continue
      for (const { specifier, line } of parseValueDynamicImports(sourceByRel.get(rel), rel)) {
        const dynamicRelative = resolveRelativeImport(rel, specifier)
        if (dynamicRelative === undefined && rule.checksBareDynamicImport !== true) continue
        const target = dynamicRelative === undefined
          ? specifier
          : staticImportCandidates(dynamicRelative).find(candidate => known.has(candidate)) ?? dynamicRelative
        if (!rule.forbids(target, specifier, { dynamic: true, rel })) continue
        violations.push({ file: rel, line, rule: rule.id, detail: `${rule.message} (${specifier})` })
      }
    }
    if (rel.startsWith('app/surface/')) {
      for (const { name, line } of findDirectAdapterConstructions(sourceByRel.get(rel), rel)) {
        if (DIRECT_APPLICATION_EXCEPTIONS.has(name)) continue
        violations.push({
          file: rel,
          line,
          rule: 'surface-constructs-direct-adapter',
          detail: `src/app/surface/** must not construct Direct semantic adapters; ${name} belongs to runtime/direct/backend-direct.ts`,
        })
      }
    }
  }

  // Rule 4: the startup static import graph.
  const startupRel = 'startup.ts'
  if (entries.some(entry => entry.rel === startupRel)) {
    const paths = reachableFrom(startupRel, buildStaticEdges(entries))
    for (const [rel, path] of paths) {
      for (const { specifier, line } of imports.get(rel) ?? []) {
        const resolved = resolveRelativeImport(rel, specifier)
        if (!STARTUP_REMOTE_COMPOSITION_RULE.forbids(resolved ?? specifier, specifier)) continue
        const via = path.length > 1 ? ` (statically reachable from src/startup.ts via ${path.join(' -> ')})` : ''
        violations.push({
          file: rel,
          line,
          rule: STARTUP_REMOTE_COMPOSITION_RULE.id,
          detail: `${STARTUP_REMOTE_COMPOSITION_RULE.message} (${specifier})${via}`,
        })
      }
    }
  }
  return violations
}

/** Scan the production `src/` tree. */
export function scanArchitecture(dir = SRC) {
  return findViolations(collectSourceEntries(dir))
}

/** The checked-in shrinking baseline of ROOT production modules (plan §20.3). */
export const SOURCE_ROOT_BASELINE_PATH = join(ROOT, 'scripts/source-root-baseline.json')

/** Read and shape-check the source-root baseline. Never auto-writes. */
export function readSourceRootBaseline(path = SOURCE_ROOT_BASELINE_PATH) {
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  const isNameList = (value) => Array.isArray(value) && value.every(name => typeof name === 'string' && name !== '')
  if (raw.version !== 1 || !isNameList(raw.stable) || !isNameList(raw.legacy)) {
    throw new Error(`unsupported source-root baseline schema in ${path} (expected { version: 1, stable: string[], legacy: string[] })`)
  }
  return { version: raw.version, stable: raw.stable, legacy: raw.legacy }
}

/** Every ROOT production module (`src/*.ts|.tsx|.mts|.cts`), sorted, directories excluded. */
export function listSourceRootFiles(dir = SRC) {
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && SOURCE_EXTENSIONS.some(extension => entry.name.endsWith(extension)))
    .map(entry => entry.name)
    .sort()
}

/**
 * Root-placement enforcement (plan §20.3): a current root module must be in
 * `stable ∪ legacy`; a `legacy` entry must still exist (stale entries are
 * removed by the PR that moves the file); a `stable` entry must still exist
 * (the facade contract changes deliberately with docs + baseline); duplicates
 * and unknown schema fail closed. The baseline is a shrinking migration
 * ledger, never an exemption mechanism.
 */
export function findSourceRootViolations(baseline, currentRootFiles) {
  const violations = []
  const current = new Set(currentRootFiles)
  const stable = new Set(baseline.stable)
  const legacy = new Set(baseline.legacy)
  for (const name of stable) {
    if (legacy.has(name)) violations.push(`src/${name} is listed in BOTH stable and legacy`)
  }
  const known = new Set([...stable, ...legacy])
  for (const name of current) {
    if (!known.has(name)) {
      violations.push(`new unclassified root production module: src/${name} (place it in a canonical layer: app/runtime/domain/client/tui/extension)`)
    }
  }
  for (const name of legacy) {
    if (!current.has(name)) {
      violations.push(`stale baseline entry: src/${name} no longer exists — remove its legacy entry in the same PR that moved/deleted it`)
    }
  }
  for (const name of stable) {
    if (!current.has(name)) {
      violations.push(`stable root entry missing: src/${name} — update the facade contract, docs and baseline deliberately`)
    }
  }
  return violations
}

/**
 * Historical feature directories retired by a completed ownership stage. TS8-A
 * retires the mixed `src/file-completion/**` directory: its single owners are
 * now canonical — `domain/file-completion/**` (neutral query/ranking/discovery
 * policy), `client/file-completion/**` (Client-local filesystem completion),
 * `tui/file-completion/**` (trigger + presentation) and
 * `runtime/direct/file-completion/**` (Direct WORKSPACE compatibility IO).
 *
 * TS8-C retires the mixed media/platform directories `src/image/**` and
 * `src/attachment/**`: their owners are now canonical — `domain/media/**`
 * (neutral media vocabulary/failures/formatting), `client/media/**` +
 * `client/clipboard/**` + `client/url/**` (Client-local capability) and
 * `app/submission/direct-*.ts` + `runtime/prepared-prompt.ts` (application
 * Direct preparation and the transport-neutral prepared prompt).
 *
 * New completion/media/platform code belongs to its canonical layer;
 * recreating an old mixed directory fails closed. Each later TS8 stage adds
 * its own entry as it retires the next historical directory.
 */
export const RETIRED_SOURCE_DIRECTORIES = ['file-completion', 'image', 'attachment']

/** Every directory directly under `src/`, sorted (the placement layer's own walk). */
export function listSourceRootDirectories(dir = SRC) {
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
}

/**
 * Fail-closed retired-directory check: a historical feature directory retired
 * by a completed stage must not reappear under `src/`. This is the
 * directory-level companion of {@link findSourceRootViolations} — the root
 * ledger governs root MODULES, this governs the retired SUBTREE placements, so
 * neither can be bypassed by choosing the other shape.
 */
export function findRetiredSourceDirectoryViolations(directories = listSourceRootDirectories()) {
  const present = new Set(directories)
  return RETIRED_SOURCE_DIRECTORIES
    .filter(name => present.has(name))
    .map(name => `src/${name}/ is a retired historical feature directory — its owners are canonical `
      + '(domain/client/tui/runtime/direct); place new code in its canonical layer instead')
}

/**
 * The retired TS8-F root MODULES (plan §11.4 assertions 3-5, §11.5): every
 * physical root removed by F1–F6, with its canonical owner recorded in the
 * master disposition ledger (plan §12). `builtins.ts` is deliberately NOT in
 * this list — F7 reclassifies it as a stable root.
 *
 * The list is a FORBIDDEN set, not a migration ledger: a recreated file (a
 * forwarding shim, an old-path re-export or a resurrected helper) and any
 * production import that still names the retired root path are both
 * violations. The root ledger governs placement; this governs retirement.
 */
export const RETIRED_SOURCE_ROOTS = [
  'authorization.ts',
  'bounded-output.ts',
  'command-policy.ts',
  'communication-policy.ts',
  'compact-text-preview.ts',
  'compaction-presentation.ts',
  'detached.ts',
  'diag.ts',
  'diff.ts',
  'disposal.ts',
  'dsh-profile.ts',
  'dsh-version.ts',
  'error-boundary.ts',
  'exit.ts',
  'focus-timing.ts',
  'focus.ts',
  'git-attribution.ts',
  'git-branch.ts',
  'legacy-settings-migration.ts',
  'local-shell-card.ts',
  'long-message-disclosure.ts',
  'presentation-lines.ts',
  'process-tui-slot.ts',
  'progress.ts',
  'provider-catalog.ts',
  'scroll-render-profile.ts',
  'search-overlay.ts',
  'search-profile.ts',
  'search.ts',
  'session-artifact-filename.ts',
  'sessions.ts',
  'skill-reference-completion.ts',
  'startup-status.ts',
  'streaming-tool-preparing.ts',
  'subagent-viewer-submit.ts',
  'subagent-viewer.ts',
  'task-browser-runtime.ts',
  'task-center-attention.ts',
  'task-presentation.ts',
  'tasks-browser.ts',
  'terminal-title.ts',
  'thinking-preview.ts',
  'tool-presentation-client.ts',
  'transcript-render-profile.ts',
  'tui-config.ts',
  'wheel-scroll.ts',
  'workflow-presentation.ts',
  'working.ts',
]

/**
 * The final TS8-F stable-root set (plan §11.1/§11.4 assertions 1-2). The
 * migration is CLOSED: no legacy root may remain and the stable set is exactly
 * these seven entries/facades/compatibility islands. Adding or renaming a root
 * is a deliberate contract change (docs + this list + the baseline together).
 */
export const FINAL_STABLE_SOURCE_ROOTS = [
  'builtins.ts',
  'commands.ts',
  'extensions.ts',
  'index.ts',
  'startup.ts',
  'transcript.ts',
  'tui-app.ts',
]

/**
 * Fail-closed retired-root check (plan §11.4/§11.5): no retired TS8-F root may
 * exist as a file, and no production module may still import one — the second
 * half is what makes a dangling old-path import a gate violation rather than a
 * typecheck-only symptom.
 * @param currentRootFiles the current `src/*.ts|tsx|mts|cts` names.
 * @param entries the collected `{ rel, source }` production entries.
 */
export function findRetiredSourceRootViolations(
  currentRootFiles = listSourceRootFiles(),
  entries = collectSourceEntries(),
) {
  const violations = []
  const present = new Set(currentRootFiles)
  const retired = new Set(RETIRED_SOURCE_ROOTS)
  for (const name of RETIRED_SOURCE_ROOTS) {
    if (present.has(name)) {
      violations.push(`retired TS8-F root recreated: src/${name} — its canonical owner replaced it; `
        + 'a root shim/resurrected helper is forbidden (plan §11.4 assertions 3/5)')
    }
  }
  for (const entry of entries) {
    // Both parsers are required: `parseImportSpecifiers` covers static imports
    // and static re-exports, `parseValueDynamicImports` covers the statically
    // knowable VALUE dynamic forms (`import('...')`, `import(`...`)`, and their
    // transparent wrappers). A computed specifier stays out of scope.
    const specifiers = [
      ...parseImportSpecifiers(entry.source, entry.rel).map(hit => ({ specifier: hit.specifier, line: hit.line })),
      ...parseValueDynamicImports(entry.source, entry.rel),
    ]
    for (const { specifier, line } of specifiers) {
      const resolved = resolveRelativeImport(entry.rel, specifier)
      if (resolved === undefined) continue
      const target = staticImportCandidates(resolved).find(candidate => retired.has(candidate)) ?? resolved
      if (retired.has(target)) {
        violations.push(`src/${entry.rel}:${line} imports the retired TS8-F root path (${specifier}) — `
          + 'import the canonical owner instead (plan §11.4 assertion 4)')
      }
    }
  }
  return violations
}

/**
 * The concrete extension-registry IMPLEMENTATIONS (plan §11.4 assertion 11).
 * The registry role is carried by these declared identities, NOT by a filename
 * convention: a renamed module that still declares the same implementation is
 * the same concrete registry and must stay under `extension/internal/**`.
 */
export const CONCRETE_EXTENSION_REGISTRY_IDENTITIES = [
  'AutocompleteRegistry',
  'CompanionPanelRegistry',
  'EditorRegistry',
  'KeybindingRegistry',
  'RendererRegistry',
  'SettingsRegistry',
  'ThemeRegistry',
]

/** The conventional concrete-registry filename (a supplementary, not primary, signal). */
const EXTENSION_REGISTRY_FILE_PATTERN = /(^|\/)[^/]*-registry\.[a-z]+$/

/** Top-level declared names of one source file (classes, functions, consts, …). */
function declaredTopLevelNames(source, rel) {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, false, scriptKindOf(rel))
  const names = new Set()
  for (const statement of file.statements) {
    if (statement.name && ts.isIdentifier(statement.name)) {
      names.add(statement.name.text)
      continue
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text)
      }
    }
  }
  return names
}

/**
 * Fail-closed concrete-extension-registry placement check (plan §11.4
 * assertion 11): every known concrete extension registry implementation lives
 * under `extension/internal/**` and nowhere else in `src/`.
 *
 * The primary signal is the IMPLEMENTATION IDENTITY
 * ({@link CONCRETE_EXTENSION_REGISTRY_IDENTITIES}) and it is checked across
 * ALL of `src/**`, so moving one of those implementations to another layer
 * (e.g. `app/surface/**`) cannot escape it; only `extension/internal/**` may
 * declare them. The conventional `*-registry.ts` filename is a supplementary
 * signal for a NEW registry and stays scoped to `extension/**` (a different
 * layer's own registry — `ClientCommandRegistry`, `FooterItemRegistry`, … —
 * carries its own identity and is out of this assertion's scope).
 * @param entries the collected `{ rel, source }` production entries.
 */
export function findConcreteRegistryPlacementViolations(entries = collectSourceEntries()) {
  const identities = new Set(CONCRETE_EXTENSION_REGISTRY_IDENTITIES)
  const violations = []
  for (const { rel, source } of entries) {
    if (rel.startsWith('extension/internal/')) continue
    const declared = [...declaredTopLevelNames(source, rel)].filter(name => identities.has(name))
    if (declared.length > 0) {
      violations.push(`src/${rel} declares the concrete extension registry ${declared.join(', ')} outside `
        + 'extension/internal/** — the registry role is carried by the implementation identity, and every known '
        + 'concrete extension registry is implemented under extension/internal/** (plan §11.4 assertion 11)')
      continue
    }
    if (rel.startsWith('extension/') && EXTENSION_REGISTRY_FILE_PATTERN.test(rel)) {
      violations.push(`src/${rel} is a concrete extension registry module outside extension/internal/** by naming `
        + 'convention — the public extension entries stay declaration/service facades (plan §11.4 assertion 11)')
    }
  }
  return violations
}

/**
 * The optional implementation packages the startup compatibility island must
 * never load (plan §11.4 assertion 14): the private vendored terminal/TUI
 * toolkit and the Tern surface runtime. A bare specifier does not make them
 * legal for the island — they are implementation, not neutral metadata.
 */
export const STARTUP_FORBIDDEN_IMPLEMENTATION_PACKAGES = ['@xmoon76/pi-tui', '@stencil-hq/tern']

/** Whether one specifier names a startup-island forbidden implementation package. */
function isStartupForbiddenPackage(specifier) {
  return STARTUP_FORBIDDEN_IMPLEMENTATION_PACKAGES.some(pkg => specifier === pkg || specifier.startsWith(`${pkg}/`))
}

/**
 * Fail-closed startup-island check (plan §11.4 assertion 14): the
 * `src/startup.ts` compatibility island is isolated from the optional
 * application/runtime/backend/TUI runner graph. It may keep its existing
 * neutral package, Node built-in, JSON-data and FULLY ERASED type imports
 * (those build no repository edge and load no implementation); a repository
 * implementation module reached statically — directly or transitively — is a
 * violation, and so is the optional implementation packages
 * ({@link STARTUP_FORBIDDEN_IMPLEMENTATION_PACKAGES}), in both their static
 * and statically knowable value-dynamic spellings. An inline
 * `import { type X } from './repo.ts'` counts because `verbatimModuleSyntax`
 * still emits a runtime module load for it.
 * @param entries the collected `{ rel, source }` production entries.
 */
export function findStartupIslandViolations(entries = collectSourceEntries()) {
  const startupRel = 'startup.ts'
  const sourceByRel = new Map(entries.map(entry => [entry.rel, entry.source]))
  if (!sourceByRel.has(startupRel)) return []
  const violations = []
  const seen = new Set([startupRel])
  const queue = [startupRel]
  // Only reachable modules can violate this island's closure. A legal
  // startup entry never requires parsing the rest of the production tree.
  while (queue.length > 0) {
    const current = queue.shift()
    const source = sourceByRel.get(current)
    const targets = new Set()
    const hits = []
    for (const hit of parseImportSpecifiers(source, current)) {
      if (hit.moduleTypeOnly === true) continue
      if (isStartupForbiddenPackage(hit.specifier)) hits.push({ specifier: hit.specifier, line: hit.line })
      const resolved = resolveRelativeImport(current, hit.specifier)
      if (resolved === undefined) continue
      const target = staticImportCandidates(resolved).find(candidate => sourceByRel.has(candidate))
      if (target !== undefined) targets.add(target)
    }
    for (const hit of parseValueDynamicImports(source, current)) {
      if (isStartupForbiddenPackage(hit.specifier)) hits.push({ specifier: hit.specifier, line: hit.line })
    }
    for (const hit of hits) {
      violations.push(`src/${current}:${hit.line} loads the optional implementation package ${hit.specifier} inside the `
        + 'startup compatibility island — the island stays isolated from the TUI/terminal implementation '
        + '(plan §11.4 assertion 14)')
    }
    for (const next of targets) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(next)
      violations.push(`src/${next} is statically reachable from src/startup.ts — the startup compatibility island `
        + 'must not enter the repository application/runtime/backend/TUI graph (plan §11.4 assertion 14)')
    }
  }
  return violations
}

/**
 * Fail-closed FINAL-state check (plan §11.4 assertions 1-2): the checked-in
 * baseline must already describe the closed migration — an empty legacy set
 * and exactly the seven stable roots. Without this a later PR could add a
 * legacy root again and the "shrinking ledger" would silently reopen.
 */
export function findFinalSourceRootStateViolations(baseline) {
  const violations = []
  if (baseline.legacy.length > 0) {
    violations.push(`the TS8-F root migration is CLOSED: no legacy root may remain, found ${baseline.legacy.length} `
      + `(${baseline.legacy.map(name => `src/${name}`).join(', ')})`)
  }
  const declared = [...baseline.stable].sort()
  const expected = [...FINAL_STABLE_SOURCE_ROOTS].sort()
  if (declared.join(',') !== expected.join(',')) {
    violations.push('the stable root set must be exactly the seven final entries/facades: '
      + `${expected.join(', ')} (found ${declared.join(', ') || 'none'})`)
  }
  return violations
}

function main() {
  const entries = collectSourceEntries()
  const baseline = readSourceRootBaseline()
  const rootViolations = findSourceRootViolations(baseline, listSourceRootFiles())
  const finalStateViolations = findFinalSourceRootStateViolations(baseline)
  const retiredRootViolations = findRetiredSourceRootViolations(listSourceRootFiles(), entries)
  const registryPlacementViolations = findConcreteRegistryPlacementViolations(entries)
  const startupIslandViolations = findStartupIslandViolations(entries)
  const remoteToDirectViolations = findRemoteToDirectViolations(entries)
  const retiredViolations = findRetiredSourceDirectoryViolations()
  if (process.argv.includes('--report')) {
    console.log(`application-architecture-gate: scanned ${entries.length} src file(s)`)
    for (const rule of ARCHITECTURE_RULES) console.log(`  rule ${rule.id}`)
    console.log(`  rule ${STARTUP_REMOTE_COMPOSITION_RULE.id}`)
    console.log('  rule remote-dynamic-import-owner')
    console.log('  rule surface-constructs-direct-adapter')
    console.log('  check concrete extension registries under extension/internal/**')
    console.log('  check runtime/remote/** -> runtime/direct/** (two reviewed HF1 bridge edges only)')
    console.log('  check startup.ts does not statically reach a repository implementation module')
    console.log('  composition zone: app/bootstrap.ts + app/bootstrap/**')
    console.log(`  source-root baseline: ${baseline.stable.length} stable + ${baseline.legacy.length} legacy root module(s)`)
    console.log(`  retired feature directories: ${RETIRED_SOURCE_DIRECTORIES.join(', ')}`)
    console.log(`  retired TS8-F roots (forbidden): ${RETIRED_SOURCE_ROOTS.length}`)
    console.log(`  final stable roots: ${FINAL_STABLE_SOURCE_ROOTS.join(', ')}`)
    return
  }
  const violations = findViolations(entries)
  if (!entries.some(entry => entry.rel === PROCESS_COMPOSITION_BOOTSTRAP_ENTRY)) {
    violations.push({
      file: PROCESS_COMPOSITION_BOOTSTRAP_ENTRY,
      line: 1,
      rule: 'process-composition-bootstrap-edge',
      detail: 'the split-Client process composition entry is missing from the production tree',
    })
  }
  if (retiredViolations.length > 0) {
    console.error('application-architecture-gate: retired source directory recreated:')
    for (const detail of retiredViolations) console.error(`  ${detail}`)
    console.error('\nSee docs/architecture/overview.md (source module placement).')
    process.exit(1)
  }
  if (retiredRootViolations.length > 0) {
    console.error('application-architecture-gate: retired TS8-F root reused:')
    for (const detail of retiredRootViolations) console.error(`  ${detail}`)
    console.error('\nSee docs/architecture/overview.md (source module placement).')
    process.exit(1)
  }
  if (finalStateViolations.length > 0) {
    console.error('application-architecture-gate: final source-root state violated:')
    for (const detail of finalStateViolations) console.error(`  ${detail}`)
    console.error('\nSee docs/architecture/overview.md (source module placement) and plan §11.4.')
    process.exit(1)
  }
  if (registryPlacementViolations.length > 0) {
    console.error('application-architecture-gate: concrete extension registry placement violated:')
    for (const detail of registryPlacementViolations) console.error(`  ${detail}`)
    console.error('\nSee docs/architecture/overview.md (source module placement) and plan §11.4.')
    process.exit(1)
  }
  if (startupIslandViolations.length > 0) {
    console.error('application-architecture-gate: startup compatibility island violated:')
    for (const detail of startupIslandViolations) console.error(`  ${detail}`)
    console.error('\nSee docs/architecture/overview.md (source module placement) and plan §11.4.')
    process.exit(1)
  }
  if (remoteToDirectViolations.length > 0) {
    console.error('application-architecture-gate: Remote client adapter reached the Direct implementation:')
    for (const detail of remoteToDirectViolations) console.error(`  ${detail}`)
    console.error('\nSee docs/architecture/overview.md and docs/architecture/host-client.md (plan §11.4 assertion 7).')
    process.exit(1)
  }
  if (rootViolations.length > 0) {
    console.error('application-architecture-gate: source-root placement violated:')
    for (const detail of rootViolations) console.error(`  ${detail}`)
    console.error('\nSee docs/architecture/overview.md (source module placement).')
    process.exit(1)
  }
  if (violations.length > 0) {
    console.error('application-architecture-gate: application-layer dependency direction violated:')
    for (const v of violations) console.error(`  src/${v.file}:${v.line} [${v.rule}] ${v.detail}`)
    console.error('\nSee docs/architecture/overview.md and docs/architecture/host-client.md.')
    process.exit(1)
  }
  console.log(`application-architecture-gate: ok (${entries.length} file(s), dependency direction clean)`)
}

if (process.argv[1] && relative(ROOT, process.argv[1]).replace(/\\/g, '/') === 'scripts/application-architecture-gate.mjs') {
  main()
}
