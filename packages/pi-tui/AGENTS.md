# pi-tui Agent Guide

`packages/pi-tui` is a vendored copy of pi-tui from the upstream pi-mono
project, pinned according to `UPSTREAM.json` (currently Earendil `v1.12.0`) —
the single source of truth for the baseline; generated reports may repeat the
pin but must not become a second hand-maintained source. It is no longer patched via
pnpm patches — all local fixes are applied directly to the source. The differential-rendering behavior in `src/tui.ts`
matches upstream; the schema-v2 `vendor-divergences.json` is the authoritative
inventory, and `DIVERGENCES.md` is the generated human report.

## Hard rules

- **Read-only by default.** Ordinary dsh-pi-tui feature/bug work must not
  modify this vendored fork unless the requested behavior cannot be
  implemented correctly through the root/public surface.

- **No convenience divergences.** A fork edit must be required by the current
  task, checked against the existing X### ledger first, and have explicit
  divergence ownership plus a guarding regression test. Cleaner, smaller,
  more direct, or easier to test is not sufficient justification.

- **Never overwrite this directory wholesale when syncing from upstream.**
  Each local divergence must be re-verified after a sync; its test and evidence
  record is listed in the generated `DIVERGENCES.md`.
- **Read the structured ledger before editing any file under `src/`.**
  `vendor-divergences.json` is the source of truth and `DIVERGENCES.md` is
  generated from it. Every record has an ID, status, category, risk, consumer
  evidence, semantic upstream comparison, retirement conditions, and guarding
  tests. Do not re-add removed kimi-only code; do not delete a hard seam
  without a host-side replacement.
- **Run the ledger gates for every re-vendor.** Use
  `pnpm gate:pi-divergence-ledger`, `pnpm generate:pi-divergences`, and
  `pnpm gate:pi-vendor-diff --strict`. Never mark a record unused from host
  grep alone: vendor-internal, inheritance/structural, host,
  public/extension, behavioral, and test/runtime ownership must all be
  explicitly audited. `ABSORBED_UPSTREAM` requires semantic `YES`; an
  `UNKNOWN` comparison cannot retire; `REMOVED_UNUSED` requires empty audited
  dependency classes plus deletion evidence; and `REDUNDANT_SHIM` requires an
  atomic replacement mapping and evidence.
- **Audit snapshots:** `UPSTREAM.json` remains the sole vendored baseline
  source. `verification.referenceSnapshots` records the immutable sources used
  during an explicit audit; it does not track repository HEAD. Refresh those
  snapshots only for re-vendor, divergence re-audit, retirement evaluation, or
  deliberate upstream-equivalence review. Neither field is a repository-HEAD
  freshness target; `auditedSourceCommit` identifies the local source snapshot
  audited in that review.
- **Source ownership:** `src/` and `test/` are upstream-owned (Earendil
  baseline + re-applied divergences). `README.md` keeps the upstream content
  plus the local fork/ledger header, which must be preserved or re-applied
  after a sync. `package.json`, `tsconfig.json`, `tsdown.config.ts`,
  `UPSTREAM.json`, `vendor-divergences.json`, `DIVERGENCES.md`, and
  `AGENTS.md` are XMoon-owned package shell — never overwrite them from
  upstream.
- **Package shell contract:** name stays `@xmoon76/pi-tui`, `private: true`,
  tsdown build producing `dist/index.mjs` + `dist/index.d.mts`. Do not
  switch to the upstream tsgo contract. The pinned Darwin arm64/x64 prebuilds
  are vendored under `native/darwin/prebuilds/` (supported surface: macOS plus
  Linux/WSL/SSH into Linux); the Linux X11 and Windows prebuilds remain
  deliberately NOT vendored. "Degrade" is input-capability loss, not a crash:
  without the matching prebuild Shift+Tab is indistinguishable from Tab and the
  Windows/Apple Terminal Shift+Enter modifier fallback is unavailable —
  `terminal.ts` falls back to sequence heuristics only, and the clipboard helper
  resolves to `undefined`. If Windows becomes a supported platform, vendor its
  matching `native/` prebuild from the pinned upstream tarball.
- **When an upstream file conflicts with a local divergence, the Earendil
  file is the base** — re-apply the necessary patch on top. Never go the
  other direction (local file as base, cherry-picking upstream code back).

## Hard gates (re-vendor acceptance)

```bash
pnpm --dir packages/pi-tui typecheck   # fork typecheck
pnpm --dir packages/pi-tui test        # fork suite (node --test)
pnpm --dir packages/pi-tui build       # fork build (dist/index.mjs + dist/index.d.mts)
pnpm gate:pi-surface-compat            # bundle: component lifecycle compat gate
pnpm gate:pi-divergence-ledger          # schema, retirement, and generated-report gate
pnpm generate:pi-divergences             # regenerate DIVERGENCES.md from the JSON ledger
pnpm gate:pi-vendor-diff --strict       # pinned source coverage, including stale-entry checks
```

`gate:pi-surface-compat` is a re-vendor hard gate, not an optional smoke.

## Re-vendor flow

This is a **diff-first** re-vendor: the new upstream tree is the base and the
local delta is transplanted onto it by hunk. Never re-implement a divergence
from its ledger prose, and never copy an old local file back over the new
upstream file.

1. Read `UPSTREAM.json` for the pinned baseline (repository, package, tag,
   commit) and freeze the fork base commit. If the fork base drifted from the
   plan, pin the new full SHA and regenerate the diffs against it.
2. Produce the three immutable diff artifacts against the OLD pinned baseline
   `U0` and the new target `U1`: `U0 → L` (the real local delta), `U0 → U1`
   (upstream evolution), and the `U0 → L` test delta. Build a **hunk-level**
   conflict matrix that maps every local hunk to its X### owner and its class
   (`KEEP_AUTO` / `KEEP_RECONCILE` / `RETIRE_CANDIDATE` /
   `REMOVE_HISTORICAL`). File-level coverage is not a substitute.
3. Construct the candidate from `U1` as the base (copy `src/` and `test/` from
   the pinned baseline) and transplant the local hunks with a per-file
   three-way merge (`git merge-file -p --diff3 U1 U0 L`). Resolve every
   conflict by hand against the upstream implementation and its callers —
   never by picking a side wholesale. Merge upstream README content while
   preserving the local fork/ledger header.
4. Re-verify each source-active record as a **contract**, not as prose to
   re-implement: every `ACTIVE` record must map to live source and a guarding
   test, and no historical record may be resurrected. A record whose local
   hunk no longer exists is either a deliberate retirement (with evidence) or
   a merge bug.
5. Re-verify every dependency class and guarding test. Update the JSON record
   when upstream absorbs a behavior or a retirement audit changes; then run
   `pnpm generate:pi-divergences` to refresh the report. Do not hand-edit
   `DIVERGENCES.md`.
6. Run the ledger and source hard gates above, then the bundle gates
   (`pnpm build`, `pnpm typecheck`, `pnpm test:bundle`).

## Testing

- This package's tests run with `node --test` (`pnpm --dir packages/pi-tui
  test`). This package has no vitest (the root `dsh-pi-tui` repo uses vitest).
- Prefer adding new narrow-width tests to the existing test file of the
  corresponding component.
