# Testing guide

This guide is the single owner for testing methodology, test-tree placement, execution types, evidence/observation standards, necessity adjudication, runnable lanes, qualification anti-patterns, and objective static guards. Product qualification tiers live in [../architecture/host-client.md#qualification-tiers](../architecture/host-client.md#qualification-tiers); worktree isolation lives in [./development.md#worktrees-and-isolation](./development.md#worktrees-and-isolation); planning/review workflows live in [./planning-and-review.md](./planning-and-review.md).

## 0. Where the tests live

| Directory | Owns |
| --- | --- |
| `test/app/` | Application lifecycle, submission, session/currentness, command authority |
| `test/architecture/` | AST / static ownership / no-new-debt guards over `src/**` |
| `test/client/` | Client-local capability (clipboard, media, local files) |
| `test/domain/` | UI-neutral policy, fold, projection |
| `test/extension/` | Public extension semantics |
| `test/integration/` | Cross-owner real composition, wire, release-package qualification |
| `test/runtime/remote/` | Remote adapter contracts |
| `test/tooling/` | Development and release tooling |
| `test/tmux/` | Native Vitest tmux terminal-tooling suite |
| `test/tui/` | TUI surface, component, keybinding, presentation, and TSP presenter unit tests |
| `test/support/` | Shared test harness — NOT test files |
| `test/fixtures/` | Test input and data — NOT test files |
| `test/compat/` | DSH compatibility configuration — NOT test files |

## 1. Core principles and contract coverage

- Cover every supported business contract, key invariant, real reachable independent failure class, and applicable platform boundary at the **minimum sufficient cost** — never every function, line, or Cartesian parameter matrix, and never a fixed coverage ratio.
- Prove both **positive** (real supported path succeeds) and **negative** (rejection, error, isolation, recovery, indeterminate/unknown state). Error-path success never substitutes for positive success.
- **Reachability** is determined by real production entry points, authoritative data, official contracts, and real consumers. **MUST NOT** add defenses or tests for states constructible only by violating internal contracts.
- Every test must have: an independently explainable failure class, a real contract, a gap not covered by existing evidence, a decision affected on failure, and proportionate maintenance/execution cost.
- Challenge every test with two counterexamples:
  1. Could the most likely real bug escape this test?
  2. Would a contract-preserving refactor, ordinary copy edit, or permitted version/registry extension falsely fail it?
- Static analysis, typecheck, build, and policy gates are **non-runtime verification**: they prove static contracts only and **MUST NOT** be claimed as runtime or feature proof. Exact source/order/version checks are admissible only when that property itself is an independent security/architecture/compatibility contract.
- Explicitly unsupported, exempted, or deferred scopes **MUST NOT** be reported as covered or `PASS`.

## 2. Test execution types and boundaries

Classify tests by the **boundary actually verified**, not by runner, filename, or legacy L1–L6 labels. Release qualification is a verification *purpose*, not a separate quality tier.

| Type | Admissible scope & primary responsibility | Forbidden overreach |
| --- | --- | --- |
| **Unit** | Minimal necessary: isolated algorithms, parsers, codecs, data transforms, genuinely complex local boundaries where integration is insufficient or uneconomical. New Unit tests must justify independent value. | **MUST NOT** generate per-function tests, assert private call order or framework guarantees, add exports/hooks solely for testing, or **use mocked interactions to prove business workflows/lifecycle**. |
| **Headless Integration** | **Default workhorse**: real business components, controllers, stores, adapters, state machines, and application composition. Verifies business flows, semantic ports, official in-process wire (when available), state propagation, focus/modal/input routing, semantic presentation, and recovery. | **MUST NOT** mock the business rule under test, bypass the claimed input/routing path, or claim real OS processes, terminals, browsers, or physical interaction. |
| **Process E2E** | Real installed/production entrypoints, OS processes, Split transport, auth, writer ownership, signals, restarts, persistence, concurrency, resource quiescence, and cleanup; minimal required topology only. | **MUST NOT** launch PTY by default, use UI copy instead of authoritative business facts, or use structural fakes to prove real process/wire contracts. |
| **Surface E2E** | User journeys, input delivery, rendering, sizing, scrolling, and real key/mouse boundaries that only a real terminal, browser, or client can prove. | **MUST NOT** dump general business regressions into screen tests, equate injected input with physical input, or freeze incidental copy/spaces/line counts/internal node shapes. |
| **Platform Qualification** | Real OS, native manager (`launchd`/`systemd`), system permissions, specific runtime, and cross-platform compatibility boundaries with exact platform/version/capability. | **MUST NOT** mark `PASS` when platform capability is missing, fake OS state, treat an emulator as the real platform, or expand into an automatic full Cartesian matrix. |

*Note:* TSP real-client headless/GUI runs are specific real-client evidence governed by [../tsp/foundation.md](../tsp/foundation.md) and [./tsp-design.md](./tsp-design.md); do not conflate them with generic Headless Integration.

## 3. Design, naming, and evidence integrity

### The seven repo testing rules

1. **Ownership First**: Place each test under the layer that owns the behavior. Never test a renamed/missing production file via stale path reads.
2. **Contract First**: Assert observable contracts and invariants, not private implementation details or brittle internal mocks.
3. **Evidence Integrity**: Never over-claim what a lane proves (e.g., unit mocks do not prove Split-process transport or physical terminal rendering).
4. **Minimal Test Infrastructure**: Reuse `test/support/` helpers (`testLifecycle`, fixtures); avoid bespoke temp-dir boilerplate or global side effects.
5. **Deterministic Async Testing**: Wait for real observable conditions, not arbitrary `sleep` timers:
   - Input → wait for composer text.
   - Enter → wait for submit callback / draft clear.
   - Surface key readiness → wait for surface readiness signal.
   - Repaint → wait for painted frame.
   - Proving something did NOT happen → bounded observation window with an inline reason comment.
6. **Discoverability & Execution Cost**: Keep unit/contract tests fast and isolated; reserve heavy cross-process / PTY suites for their dedicated lanes.
7. **Case Titles**: Describe trigger condition and observable outcome (`a late detach of surface A does not unbind the newer surface B`), never milestone/PR/review/case-ID prefixes (`PR5 §1C-3`, `A14`, `M5`, `T63`).

### Authoritative source → decision → sink proof

- Every load-bearing authority, classification, routing, currentness, authorization, or lifecycle decision MUST have at least one real **`authoritative source → real decision → route/admission → observable sink`** proof.
- **Forbidden substitutes**: injecting precomputed booleans/owners, calling downstream handlers directly, or stitching structural fakes with standalone GUI demos cannot prove a missing chain. Test names containing `real-host`/`parity`/`integration` never upgrade evidence.
- **Event-driven terminal/ownership proof**: verify the real producer, ordering relative to mutation/claim, identity, sibling outcomes, and correlated authoritative post-state (see [./planning-and-review.md#3-authority-lifecycle-and-event-admission](./planning-and-review.md#3-authority-lifecycle-and-event-admission)). A genuine ACK, Promise settle, channel death, or single idle/empty read does **not** automatically prove business termination. Prove both **safety** (unproven work stays fenced) and **liveness** (proven terminal work recovers).
- **Prefer authoritative business oracles over incidental UI copy**: use UI oracles only for presentation/interaction contracts or to confirm target/focus/admission before the next real input. **MUST NOT** add production test hooks or dedicated RPCs solely to dodge UI assertions.
- **Input provenance**: distinguish headless injection, real terminal/browser injection (`TMUX_KEY_INJECTED`), control-channel injection (`CONTROL_INJECTED_INPUT`), and physical user input (`PHYSICAL_MOUSE_VERIFIED`). Never claim direct controller calls prove real input routing.

### Fixtures and isolation

- Fixtures, supervisors, probes, helpers, and fault injection each need an independent necessary responsibility — adjudicate test value before building infrastructure.
- Never let test fixtures drive production architecture, create shadow business authority, or turn receipts into a second state machine.
- For new or materially changed production-equivalent fixtures, document real prerequisites, doubles, deliberate omissions, and claim limits. Missing base services mean fixing the fixture unless production truly lacks an owner.
- Maintain real identity, resource ownership, isolation, negative controls, and quiescent cleanup. Unverified cleanup is **not** `PASS`. Retire exclusive test infrastructure once its consumers are removed.

## 4. Qualification test anti-patterns (hard traps)

Avoid these verified local/harness traps when writing or reviewing qualification and lifecycle tests:

- **Assertions must be able to fail**: `RegExp.exec` returns `null` on mismatch (use `assert.match`); `waitFor()` returns `void`, so `assert.equal(await waitFor(...), true)` is always false.
- **Held gates always need guaranteed release**: register `life.defer(() => release())` immediately upon creating a held gate, or failure paths hang forever.
- **Race predicates must be false before the race happens**: check authoritative facts (e.g., new row rendered and old row retired; `defined` and distinct generation ID), never `"field !== undefined"`.
- **Stale payload: read first, then hold**: wrappers must `await` the original read and assert its content *before* holding, then return that saved value upon release.
- **Positive controls assert settled results**: verify what the authoritative provider actually returned, not merely that a second read started.
- **Fixture clock contract**: `session.append` uses `Date.now()`; `TTFT = max(0, firstChunk - stepStart)`; `TPS decode = max(0, assistantMessage - firstChunk)`. Anchor chunks in the future or wait genuinely before appending messages; validate literals with an offline fold probe.
- **Held submit occupies the FIFO turn**: drive reconnect/concurrency races via official `connection.reconnect()`, not by blocking a FIFO submit turn.
- **Mutation discrimination (three laws)**:
  1. The mutation must be faithful (verify behavior actually changed; a no-op mutation produces false green).
  2. The fixture must replicate production ordering and real registration order.
  3. A non-discriminating witness **MUST NOT** be packaged as proof (report the limitation and the true witness recipe honestly).
- **Evidence through the real consumer (three traps)**:
  1. Never bypass/recompute — observe on the **actual consumer instance created by production** (patch its existing method and continue the real path).
  2. When patching a production method, **MUST NOT** use `.bind` (pins receiver to the prototype and silently takes the default branch while passing) — save the **unbound** original function, invoke `original.call(instance, ...)`, and restore the exact same function identity on teardown.
  3. Recorders must be 1:1 pass-through: `const v = orig.call(this); record(v); return v`, and assert `calls === 1`.
- **Cordis service identity requires unwrapping traceable proxies**: `ctx.get(service)` returns a fresh proxy per call; unwrap with `service[symbols.original] ?? service` *before* comparing/asserting (otherwise assertion errors can be swallowed by the proxy).

## 5. Test change necessity, execution, reuse, and failure adjudication

### Necessity adjudication (`KEEP / REDUCE / RETIRE / ADD`)

- Before adding, editing, migrating, keeping, or deleting tests, read all affected tests, semantically distinct assertions, waits, helpers/fixtures, production paths, and current contracts — never just test names or final `expect`s.
- Derive the minimum sufficient evidence set from **current contracts**. Historical test designs, past `KEEP` labels, or old qualification matrices carry no independent retention authority (explicit still-valid mandatory acceptance obligations excepted).
- Decide `KEEP / REDUCE / RETIRE / ADD` *before* editing. Only record a compact scope/disposition list in the plan when test governance itself is the task; never build per-assertion ledgers for ordinary tasks.
- When retiring tests, prove the surviving contract coverage, any lost independent protection, consumers, and exclusive infrastructure cleanup; changing an explicit mandatory Owner acceptance obligation requires Owner amendment under [./planning-and-review.md#plan-drift-and-anti-patch-convergence](./planning-and-review.md#plan-drift-and-anti-patch-convergence).
- Execute every added, modified, and migrated/retained in-scope test after edits — never substitute sampling, typecheck, or older `PASS` runs. Retired tests do not need re-execution to reproduce history; their handoff relies on surviving/new proof.

### Execution, evidence reuse, and failure triage

- **Zero discovered tests is NOT `PASS`.** Use repo commands, exact candidate/version/environment, and preserve failure phase, identity, and diagnostics without leaking secrets.
- **Valid reuse**: existing evidence is reusable when production code, artifacts, semantics, qualification inputs, and environment applicability are unchanged and provenance is real. Do not invalidate purely because a SHA changed, and **MUST NOT** claim older evidence ran on current `HEAD`.
- **Semantic-delta requalification**: test-only fixes do not invalidate unchanged production Smoke/Browser/Upgrade proof, but any semantic change to shared meaning, authority, lifecycle, or routing requires re-verifying affected production callers, symmetric paths, and real `source → sink` (prior evidence that bypassed the new decision is invalid).
- **Failure triage**: separate (1) real product defect, (2) test/probe defect, (3) invalid/stale requirement, (4) environment failure, and (5) evidence gap. `flaky` is a symptom, not a root cause. Invalid positive controls, timeouts, misses, or missing environments never prove lack of capability. **MUST NOT** chase green by extending timeouts, adding sleeps/retries, loosening assertions, or adding fallback copy branches. Report honest `PASS / FAIL / NOT_VERIFIED / N/A` (with reason).
- **Release qualification**: verifies the **actual packed release artifact** (package identity, contents/dependencies, install/entrypoint, supported startup modes, runtime/platform, basic real user path, exit/cleanup, upgrade/compat boundaries). Source headless success never substitutes for packed artifact proof, and passing tests never self-authorize release.

## 6. Running the tests

| Command | What it runs |
| --- | --- |
| `mise run test:product` | Product behavior suite (packaging safety gate) |
| `mise run test:tooling` | Development and release tooling suite |
| `mise run test:tmux` | Native Vitest tmux terminal-tooling suite (real PTY cases require `tmux` + Python on POSIX) |
| `mise run test:fork` | Vendored `packages/pi-tui` suite |
| `mise run test` | All of the above |
| `mise run verify:release` | Full explicit release pipeline |

### Split-process Vitest E2E

Config: [vitest.split.config.ts](../../vitest.split.config.ts). Harness: [split-process-fixture.ts](../../test/support/split-process-fixture.ts), [split-host-supervisor.mjs](../../test/support/split-host-supervisor.mjs).

```sh
mise exec -- pnpm exec vitest list --config vitest.split.config.ts --project <project> --filesOnly
mise exec -- pnpm exec vitest run --config vitest.split.config.ts --project <project> <repo-file> [--testNamePattern '^<title>$']
```

Fresh single-package tarball smoke & split-process candidate run:

```sh
env -u DSH_TEST_INSTALL_CACHE_ROOT \
  mise exec -- pnpm smoke:official-presets -- /absolute/immutable/candidate.tgz

env -u SPLIT_VITEST_PNPM_CACHE_ROOT \
  SPLIT_VITEST_TMP_BASE=/absolute/private/run-root \
  SPLIT_VITEST_CANDIDATE_TGZ=/absolute/immutable/candidate.tgz \
  mise exec -- pnpm test:split:process:core   # core process E2E; use `pnpm test:split:process` for Release business suite
```

Supervisor signal probe ([split-supervisor-signal-probe.mjs](../../test/support/split-supervisor-signal-probe.mjs)):

```sh
mise exec -- node test/support/split-supervisor-signal-probe.mjs --mode process-worker-kill --at <window>
mise exec -- node test/support/split-supervisor-signal-probe.mjs --mode process-main-signal --signal SIGTERM
```

### Isolated single-file and probe runs

```sh
mise exec -- pnpm test:product -- --maxWorkers=4
```

Run inside a repo-local temp root when isolating filesystem artifacts:

```sh
mkdir -p temp/test-runs
TMPDIR="$PWD/temp/test-runs" TMP="$PWD/temp/test-runs" TEMP="$PWD/temp/test-runs" \
  node scripts/run-with-temp-root.mjs \
  node node_modules/vitest/vitest.mjs run --config vitest.config.ts \
    --project tooling test/tooling/static-test-scan.vitest.mjs --passWithNoTests=false
```

Clean up retained failure artifacts after investigating diagnostics (see [split-smoke-diagnostics.mjs](../../scripts/lib/split-smoke-diagnostics.mjs)).

## 7. Adding a test — the checklist

- [ ] Placed in the owning `test/<layer>/` directory.
- [ ] Tests the public/semantic contract (`source → decision → sink`), not internal helper trivia or mocked core rules.
- [ ] Uses deterministic condition waits (no unreasoned fixed `setTimeout`) and guarantees held-gate release.
- [ ] Cleans up temp directories, timers, and child processes via `testLifecycle`.
- [ ] Plain behavior title without PR/ticket prefixes.

## 8. The objective guards

| Rule | Guard | Where |
| --- | --- | --- |
| Static scan scope | Covers native tests at every depth, excluding infrastructure and Split | `test/tooling/static-test-scan.vitest.mjs` |
| Deterministic async | New unreasoned fixed waits outside the recorded floor fail | `test/tooling/static-test-scan.vitest.mjs` |
| Ownership First (read side) | Every production path read by a test must exist | `test/tooling/static-test-scan.vitest.mjs` |
| Runner & architecture rules | Bare-`void` allowlist, layer dependency direction, root ledger | `test/architecture/**` |

## 9. What this document does NOT own

- Live tmux interaction recipes → [./tmux-testing.md](./tmux-testing.md)
- Tern pane / GUI measurement runbooks → [./tern-pane-testing.md](./tern-pane-testing.md), [./tern-gui-testing.md](./tern-gui-testing.md)
- TSP design & visual acceptance methodology → [./tsp-design.md](./tsp-design.md)
- Release pipeline verdict & packaging gates → [./releasing.md](./releasing.md), [package.json](../../package.json)
