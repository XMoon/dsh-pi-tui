# Testing guide

This guide owns test directory placement, the seven testing rules, runnable test lanes, and objective static guards. Product qualification tiers live in [../architecture/host-client.md#qualification-tiers](../architecture/host-client.md#qualification-tiers); worktree isolation lives in [./development.md#worktrees-and-isolation](./development.md#worktrees-and-isolation).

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

## 1. The seven rules

1. **Ownership First**: Place each test under the layer that owns the behavior. Never test a renamed/missing production file via stale path reads.
2. **Contract First**: Assert observable contracts and invariants, not private implementation details or brittle internal mocks.
3. **Evidence Integrity**: Never over-claim what a lane proves (e.g. unit mocks do not prove Split-process transport or physical terminal rendering).
4. **Minimal Test Infrastructure**: Reuse `test/support/` helpers (`testLifecycle`, fixtures); avoid bespoke temp-dir boilerplate or global side effects.
5. **Deterministic Async Testing**: Wait for real observable conditions, not arbitrary `sleep` timers:
   - Waiting for input → wait for composer text.
   - Waiting for Enter → wait for submit callback / draft clear.
   - Waiting for surface key readiness → wait for surface readiness signal.
   - Waiting for repaint → wait for painted frame.
   - Proving something did NOT happen → bounded observation window with an inline reason comment.
6. **Discoverability & Execution Cost**: Keep unit/contract tests fast and isolated; reserve heavy cross-process / PTY suites for their dedicated lanes.
7. **Case Titles**: Write plain behavior-describing titles (`a late detach of surface A does not unbind the newer surface B`), never PR/ticket/round prefixes (`PR5 §1C-3`, `P1-3`, `M5`, `B3 F4`).

## 2. Running the tests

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
  mise exec -- pnpm test:split:process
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

## 3. Adding a test — the checklist

- [ ] Placed in the owning `test/<layer>/` directory.
- [ ] Tests the public/semantic contract, not internal helper trivia.
- [ ] Uses deterministic condition waits (no unreasoned fixed `setTimeout`).
- [ ] Cleans up temp directories, timers, and child processes via `testLifecycle`.
- [ ] Plain behavior title without PR/ticket prefixes.

## 4. The objective guards

| Rule | Guard | Where |
| --- | --- | --- |
| Static scan scope | Covers native tests at every depth, excluding infrastructure and Split | `test/tooling/static-test-scan.vitest.mjs` |
| Deterministic async | New unreasoned fixed waits outside the recorded floor fail | `test/tooling/static-test-scan.vitest.mjs` |
| Ownership First (read side) | Every production path read by a test must exist | `test/tooling/static-test-scan.vitest.mjs` |
| Runner & architecture rules | Bare-`void` allowlist, layer dependency direction, root ledger | `test/architecture/**` |

## 5. What this document does NOT own

- Live tmux interaction recipes → [./tmux-testing.md](./tmux-testing.md)
- Tern pane / GUI measurement runbooks → [./tern-pane-testing.md](./tern-pane-testing.md), [./tern-gui-testing.md](./tern-gui-testing.md)
- Release pipeline verdict & packaging gates → [./releasing.md](./releasing.md), [package.json](../../package.json)
