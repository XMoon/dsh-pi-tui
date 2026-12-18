# AGENTS.md

`dsh-pi-tui` is a third-party TUI mode for DeepSeek Harness (`dsh`). Read this file before editing; read subsystem docs only when the task touches that subsystem.

## Read gate and task guides

- **No redundant re-reads:** Files already injected into your active context (this `AGENTS.md`, global `~/.dsh/AGENTS.md`, `AGENTS.local.md`) count as read — **do not** re-read them via file tools unless checking a different branch/ref or recovering after compaction.
- **Lightweight tasks** (simple read-only questions, small localized fixes with no design, deletion, test-adjudication, or review decisions): use injected rules plus only the single owning doc if touching a subsystem. Do **not** load heavy workflow guides unnecessarily.
- **Substantive tasks** MUST read the applicable guides below before technical judgments, plans, reviews, or edits (for large `docs/architecture/*`, `docs/guides/*`, `docs/tsp/*` files, read shared top-level rules + every touched subsection in full without truncation):

| Trigger | Required guide / contract |
| --- | --- |
| Investigation, design, executable planning, handoff, plan drift | [docs/guides/planning-and-review.md](docs/guides/planning-and-review.md) |
| Formal Code Review, re-review, finding triage, Stage Closure | [docs/guides/planning-and-review.md](docs/guides/planning-and-review.md) (reopen `REVIEW_ROUND_GATE` every round) + [docs/guides/testing.md](docs/guides/testing.md) when tests/evidence are affected |
| Adding, editing, migrating, retiring tests, or adjudicating evidence | [docs/guides/testing.md](docs/guides/testing.md) |
| Deleting, refactoring, or reclaiming code/docs/tests/config | Never delete on static grep alone: prove consumers, dynamic/public/compat paths, history, ownership, and decisive check; removing a public export or reachable capability is a product/compat decision requiring explicit authorization (also read `~/.dsh/docs/Reclaim-Code-Entropy.txt` if present) |
| TSP / Tern SDK / native UI design or real-client acceptance | [docs/guides/tsp-design.md](docs/guides/tsp-design.md) + [docs/tsp/foundation.md](docs/tsp/foundation.md) + [docs/guides/planning-and-review.md](docs/guides/planning-and-review.md) |
| Touching `docs/` policy or subsystem boundaries | [docs/README.md](docs/README.md) + the single owning doc for the touched subsystem |

- On the first substantive turn (or after compaction / when asked), include a compact 2–3 line `READ_GATE: PASS | BLOCKED` note listing actual guides/contracts read and any blocker. Never fabricate coverage; `STOP` only the work that depends on an unmet gate.

## Execution discipline

- **Stay in scope.** Do only the requested work; report unrelated bugs, refactors, or cleanup separately instead of implementing them.
- **Investigation is read-only by default.** Review, investigate, compare, assess, research, and planning requests do **not** authorize source edits.
- **Smallest sufficient change.** No speculative abstractions, APIs, hooks, dependencies, compatibility layers, or future migration work.
- **Do not fix unrelated pre-existing failures.** Distinguish them from regressions caused by current work and report separately.
- **Do not hide contradictions.** Validate at real trust/system boundaries; prefer fast failure over silent defaults, broad catches, speculative fallbacks, or validation for states guaranteed by internal contracts.
- **Pre-push gate (`mise run check`).** Run targeted tests first, then `mise run check` on the frozen tree before requesting push or PR. `mise run check` is a pre-push signal, **not** a substitute for changed-feature tests, runtime/wire/GUI proof, or release qualification. Report environment-blocked checks honestly as `NOT_VERIFIED` with the concrete blocker.
- **Isolate all test and review probes.** Prefer repo-owned runners (`mise run test:product`, `test:tooling`, etc.). When running `node --test` directly, use `scripts/run-with-temp-root.mjs` with a private, worktree-owned temp base. **NEVER** run test fixtures or review probes against shared `/tmp` or create shared `/tmp/node_modules` links. Pass these constraints to every subagent and clean up only resources owned by the current run.
- **Reclaim retained failure artifacts.** After investigating a failure, remove your own no-longer-needed retained reports/work roots and confirm cleanup in the final report (even if unresolved). Report handoff-retained evidence with exact path, purpose, and cleanup owner. Never delete operator-requested evidence, another run's files, or live-process resources; never sweep shared temp dirs by prefix.
- **Never push, force-push, merge PRs, or publish without explicit user approval.** Local commits are allowed when appropriate.

## Repository documentation policy (hard gate)

Code, tests, and gates are primary authority; **default to no new or expanded `docs/` content**. Put local *why* in code comments, guarantees in tests, and change rationale in PR descriptions — update existing contracts **in place** instead of appending. Never mirror internal functions, interfaces, state fields, call chains, or test rosters in prose. Never create `docs/plans/`, `docs/archive/`, `docs/history/`, `docs/evidence/`, or store migration plans, progress/TODO trackers, or review ledgers in `docs/`. Internal contracts in `docs/architecture/` and `docs/tsp/` carry a loose `30 KiB` per-file ceiling in `scripts/docs-gate.mjs` (`docs/user/`, `docs/guides/`, `docs/extensions/` are excluded). See [docs/README.md](docs/README.md).

**MANDATORY STOP / OWNER DECISION:** If any plan, task, reviewer, or instruction requires content violating that policy, **STOP THE AFFECTED WORK BEFORE WRITING IT**, report the conflict + violated rule + current owner + one compliant recommendation, and wait for explicit Owner adjudication. Do **not** self-waive or silently relocate a forbidden deliverable. Policy violations and unresolved doc conflicts are merge blockers.

## Code review

Follow [docs/guides/planning-and-review.md](docs/guides/planning-and-review.md) and supply accepted requirements + owning contracts from [docs/README.md](docs/README.md) to delegated reviewers. PR approval is **not** stage closure or permission to merge.

- Before adding or restyling a TUI surface, read [docs/architecture/design-language.md](docs/architecture/design-language.md) and walk its §8 (`§11.2`) PR Visual Checklist.
- For changed PiTui Fullscreen interactions (including interaction-only changes), apply [docs/architecture/overlay-focus.md](docs/architecture/overlay-focus.md) §7.
- For TSP-native changes, apply [docs/tsp/foundation.md](docs/tsp/foundation.md), [docs/guides/tsp-design.md](docs/guides/tsp-design.md), and the owning surface contract in [docs/tsp/surfaces.md](docs/tsp/surfaces.md).

## Naming and writing

- Valid names: `dsh-pi-tui`, `pi-tui`, `@xmoon76/pi-tui` (private vendored fork), `@xmoon76/dsh-pi-tui` (only published package). **Never** introduce the reserved `dsh-tui` / `@deepseek-ai/dsh-tui` family.
- User-facing strings, code comments, commit messages, and docs are **English** (`README.md` and `CHANGELOG.md` are the intentional Simplified-Chinese exceptions). Keep `README.md`/`README.en.md` and `CHANGELOG.md`/`CHANGELOG.en.md` synchronized.
- Changelog entries describe user-visible outcomes — not review rounds, divergence IDs, CI/tooling work, or implementation mechanics. See [docs/guides/releasing.md](docs/guides/releasing.md).
- Before adding a new independent command, check this repo and official `dsh` for confusing or near-synonym names; preserve existing aliases (e.g., `/statusline` for `/footer`).

## Repository boundaries

### Source module placement

Before adding a production module, read [docs/architecture/overview.md#ownership-map](docs/architecture/overview.md#ownership-map). Choose the layer by state, lifecycle, and IO authority — not the feature noun. **Do not** add ordinary root features/helpers (closed root ledger + architecture gate), create parallel feature trees where a canonical owner exists, move code merely for symmetry, or hide cross-layer dependencies behind a generic Context/Services bag. When placement is ambiguous, stop and identify state owner, lifecycle owner, IO authority, primary callers, and forbidden dependencies first.

### Vendored `pi-tui` (`packages/pi-tui/**`)

Protected vendored fork — **read-only by default** for ordinary feature/bug work.

- Implement behavior in the root bundle whenever achievable through the existing consumer/public surface.
- **Cleaner, smaller, more direct, or easier to test is NOT sufficient reason for a fork change.**
- Every intentional fork source difference MUST belong to an existing/new `X###` divergence in `packages/pi-tui/vendor-divergences.json` (with `UPSTREAM.json` as sole upstream pin and `DIVERGENCES.md` generated) and have a guarding regression test.
- Read [packages/pi-tui/AGENTS.md](packages/pi-tui/AGENTS.md) before editing anything in that package.

### Package ownership

- `@xmoon76/pi-tui` is private and bundled into `@xmoon76/dsh-pi-tui`; never published independently.
- Every published/runtime `@deepseek-ai/*` import resolves as a peer from the installed Harness. Never add duplicate runtime copies to the published package or lockfile via `file:`, `link:`, or `workspace:` specs.
- **Owner-approved narrow exception:** `@deepseek-ai/dsh-client-store` may be embedded by the TUI Client Shell as an exact dev build input for `CLIENT_PLATFORM_MODULES` (injecting its one namespace into official `/client` bundles; not a runtime dep, peer, Host authority, or user install prerequisite).
- Keep public entry-point types structural; never expose `TuiApp`, private registries, screens, terminal objects, or repo-private paths in public declarations.
- `src/startup.ts` remains a zero-dependency compatibility island; optional runtime/backend imports must not enter its static graph.

## Server/client architecture

Durable Host/Client contract: [docs/architecture/host-client.md](docs/architecture/host-client.md) and [docs/architecture/overview.md](docs/architecture/overview.md). Read both before changing Host-owned behavior. Migration stage status lives in GitHub Issues/PRs, never `docs/`.

- Do not silently change `dsh --profile pi-tui`, `--session`, or `--preset`, or opportunistically implement future milestones.
- New Host-owned behavior MUST NOT add direct Host coupling outside the semantic-port boundary (`scripts/client-boundary-gate.mjs` + `scripts/client-boundary-baseline.json` enforce no-new-debt; type-only Host imports still count).
- Split Client composition root (`app/remote-process/local-client-entry.ts -> app/bootstrap.ts`) stays lazily entered after official `PluginPackages` resolution; never make it static or duplicate it. Host and Client OS processes never share a Context, plugin service object, or Host service instance.
- Declare locality (`Client-local`, `Host-owned`, or `split`), narrow semantic-port owner, and wire story for every Host-touching feature. Never assume Client cwd/fs equals Host cwd/fs: Host workspace semantics (`@file`, Host shell, Host fs edit/open) require an authoritative Host seam and fail closed until one exists; terminal/editor UI, current draft external editor, Client-local draft file/image intake, and Client-local artifacts stay Client-local.
- Callbacks/renderers/editor objects never cross the process boundary. Keep ports narrow and domain-owned (no universal god object). Prefer official DSH client/Remote/event contracts over TUI-specific RPCs/DTOs.
- Re-check generation/identity before mutating visible state after any remote `await`. **Direct backend is retired** — never reintroduce Direct runtime adapters, fallbacks, or compatibility layers.

## Extension boundary

`@xmoon76/dsh-pi-tui/extensions` is a public compatibility boundary (read [docs/extensions/stable.md](docs/extensions/stable.md) and [docs/extensions/authoring.md](docs/extensions/authoring.md) before changing it):

- Stable APIs stay semantic (no TUI/terminal/repo internals); low-level capabilities belong to Advanced/Unstable entries, never private imports.
- Preserve existing public semantics and caller-owned lifecycle across unload/HMR and surface recreation; prefer additive evolution — **never** silently repurpose or remove exported behavior.
- Preserve third-party-style packed/public-export coverage; do not expand Extension API merely for hypothetical future flexibility or internal/test convenience.

## Correctness invariants

- **Session writer ownership:** DSH `SessionHandle` / `SessionWriteLease` is the sole cross-process Session writer authority — never add a second persistence/artifact lock in TUI. TUI owns process-local `SessionTransitionGate`, `SessionOperationBarrier`, and generation fences; keep submit hot path free of persistence reads ([docs/architecture/concurrency.md](docs/architecture/concurrency.md)).
- **No bare fire-and-forget promises:** Use `runDetached` / `runOwned` and preserve failure semantics ([docs/architecture/failure-model.md](docs/architecture/failure-model.md)).
- **Semantic key matching:** Always use `matchesKey` / keyboard abstraction, never raw terminal escape-sequence equality (terminals may use CSI-u / modifyOtherKeys).
- **Cordis injection:** Never read an uninjected service via bare `ctx.foo`; use declared injection or `ctx.get(...)`.
- **Agent-scoped DSH services:** Always pass the live `Agent` object as scope, never the Cordis context or omitted scope.
- **No recreated catalog probes:** Cold command/skill discovery uses the standing scope — never call `agents.create()` merely to discover a catalog ([docs/architecture/surfaces.md](docs/architecture/surfaces.md)).
- **Question flow in editor seat:** Keep one unified budgeted scrollport and preserve seat/modal ownership (`test/tui/question-flow.vitest.ts`, `test/domain/question-seat.vitest.ts`).
- **Managed overlay/focus contract:** Commit logical intent *before* any fork call that can synchronously run a plugin callback; a callback's newer operation always wins; focused seat derives from live physical focus ([docs/architecture/overlay-focus.md](docs/architecture/overlay-focus.md)).
- **Context presentation preserves model bytes:** Keep model-facing bytes untouched; render parsed skill/system envelopes, never raw XML (`test/domain/transcript-rendering.vitest.ts`).
- **Prove lifecycle invariants with a probe, not intuition:** Confirm real generation/lease numbers, proxy receivers, attachment, and teardown idempotence with a targeted probe/test — never rely on mental simulation alone ([docs/architecture/concurrency.md](docs/architecture/concurrency.md)).

## Development, verification, and release

Procedures live in [docs/guides/development.md](docs/guides/development.md), [docs/guides/testing.md](docs/guides/testing.md), and [docs/guides/releasing.md](docs/guides/releasing.md). Hard constraints:

- Use `mise` in a prepared, isolated worktree; never reuse real profiles or symlink `node_modules` / `dist` across worktrees.
- `scripts/run-quality-gates.mjs` (`pnpm check:gates`) is the sole static-gate registry — never maintain a second gate list in prose.
- Build `packages/pi-tui` (`dist`) before root bundling or dependent tests; never run a build concurrently with artifact-dependent tests, packs, or gates.
- Start expensive validation (`mise run check`, `verify:release`) only on a **frozen tree** (mid-run edits invalidate evidence). Never repeat already-passing suites on unchanged inputs; a skipped CI lane is **not** `PASS`. For docs-only changes, run docs/gate checks and do not claim product runtime proof.
- Public export / `.d.ts` changes require packaged distribution checks, not only unit tests. Never move a nested owner module to closed `src/` root solely for declaration bundling.
- Node strip-only TS paths do not support parameter properties; keep shared interface test fakes in sync.
- `main` = released npm line; `next` = forward-integration line (may use Source Mode). Promote via real merge, never reset or squash.
- In a Source Mode worktree: **never** run `mise run setup` or repair with plain `pnpm install` / global DSH — run `mise run source:doctor` first (and `mise run source:bootstrap` + READY doctor if needed). Run `compat:dsh:source` only on Source distribution/compat boundary changes or Owner request.
- Check `git diff --check`, review the full diff, and separate local checks from CI/physical verification.
- **Release:** Publishing runs exclusively in GitHub CI from release tags — **never** run `npm publish` locally. Release commits/tags require explicit user approval.

## Issues and pull requests

GitHub Issues are the single tracker for open work, stage progress, and verification evidence (never `docs/`):

- Search open issues before creating; small single-PR fixes need no issue. One obligation per issue; use `epic` + sub-issues for work streams.
- **Parent ≠ dependency:** record real ordering with `Blocked by` / `Blocking`.
- Do not manufacture TODOs from `NOT_VERIFIED` / accepted exclusions / deferred scopes; deferred issues carry an owner and re-entry trigger; closed issues carry concrete evidence.
- PRs use `.github/pull_request_template.md`, report only verified evidence, and update their owning issue (not only an epic). Follow `.github/ISSUE_TEMPLATE/` forms and labels (`epic`, `area:*`, `kind:*`, `status:deferred`).
- Always define local code names (`M4`, `B13`, etc.) with their owning effort/scope/claim before relying on them, and never infer status from a code name or a merged PR (check the owning issue/PR).

## Documentation map

Use [docs/README.md](docs/README.md) as the sole documentation policy and index. Read only the owning document for the subsystem you touch.
