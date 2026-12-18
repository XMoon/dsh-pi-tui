# dsh-pi-tui documentation

This directory is the repository's durable technical documentation. Code, tests, and gates are the primary authority for implementation state; `docs/` retains only (1) high-level architecture abstractions and ownership maps, (2) non-code-derivable invariants, boundaries, and must-nots, and (3) user-facing guides (`docs/user/`) and reusable contributor/ops runbooks (`docs/guides/`).

## Policy (MUST)

Default to **no new or expanded `docs/` content**. The same admission rule applies to new files, new sections, and added paragraphs in existing documents:
- **Code-first offloading**: Local *why* explanations belong in code comments; behavioral guarantees belong in test assertions; change rationale and review history belong in PR descriptions / GitHub Issues — not `docs/`.
- **Replace in place, never append-only**: When a durable contract changes, edit or replace the affected rule in place and delete obsolete text rather than appending patch paragraphs.
- **No implementation mirrors**: Never mirror internal functions, TypeScript interfaces, state fields, call chains, file/registration rosters, or test inventories in prose.
- **Single owner per fact**: Link to the owning doc; never copy it.
- **30 KiB circuit-breaker**: `scripts/docs-gate.mjs` enforces a loose `30 KiB` (`30,720` bytes) single-file ceiling on internal contract docs under `docs/architecture/` and `docs/tsp/`. User docs (`docs/user/`), guides (`docs/guides/`), and extension docs (`docs/extensions/`) are excluded from this ceiling.

Never add or retain implementation plans, milestone roadmaps, progress/TODO/debt trackers, PR/review/qualification ledgers, dated investigations, or version-pinned measurements. Do not create `docs/archive`, `docs/history`, `docs/plans`, or `docs/evidence`.

Planners must not prescribe documentation updates mechanically; executors must not expand them on their own. Reviewers requesting new or expanded documentation bear the same necessity burden as any other proposer.

## STOP / Owner adjudication

If any accepted plan, PR task, reviewer, checklist, or instruction requires creating or updating a `docs/` artifact that violates this policy, STOP THE AFFECTED WORK BEFORE WRITING IT. Report the conflicting requirement, requested path/content, policy violation, current source of truth, and one recommended compliant disposition; request explicit Owner adjudication before resuming.

## Canonical map

### Index and assets

| Path | Audience | What it owns |
|---|---|---|
| `README.md` | everyone | This policy and the complete documentation index |
| `dsh-pi-tui.png` | readers of the root README | Published screenshot asset; not a contract document |
| `dsh-pi-tui-shared-session.svg` | readers of the root README | Illustrative multi-client Daemon diagram; not an architecture contract |

### `user/` — user-facing manuals (excluded from internal dev reading & size cap)

| Path | Audience | What it owns |
|---|---|---|
| `user/daemon.md` | users | Local daemon mode (Linux/macOS/native Windows), backend selection, safe Host control and optional OS supervision |
| `user/footer.md` | users | `/footer` builtin items, styles, custom text/commands, extension items and troubleshooting |
| `user/dsh-compatibility.md` | users/contributors | Semver/prerelease matching method, manifest/matrix/mode authority, Session V2/V3 data handling, Source Mode validation |
| `user/native-client.md` | consumers | Typed headless Native Client entry, owned Session handles, result/currentness semantics and official runtime limits |

### `architecture/` — long-lived internal contracts (`<= 30 KiB` each)

| Path | Audience | What it owns |
|---|---|---|
| `architecture/overview.md` | contributors | Ownership map and canonical layers, dependency direction, composition zone, closed-root placement contract |
| `architecture/host-client.md` | contributors | Host/Client locality, semantic ports, Split transport, Host-owned authorities, currentness and qualification tiers |
| `architecture/host-daemon.md` | contributors | Profile-scoped daemon supervision, Host startup environment, log emission and headless Daemon/Web/ACP CLI contracts |
| `architecture/host-acp.md` | contributors | Host-owned local ACP v1 front door, stdio bridge, bounded protocol admission and session-view contract |
| `architecture/concurrency.md` | contributors | Session writer authority (`SessionHandle`/`SessionWriteLease`), `withWriter` vs `runControl`, `WriteOutcome`, generation fences and Client detach |
| `architecture/failure-model.md` | contributors | `runDetached`/`runOwned` promise ownership, distinct failure phases, error observation, bare-`void` allowlist and operation identity |
| `architecture/surfaces.md` | contributors | Consolidated Client surface invariants: interaction/submission, Session Workspace, Settings Workspace, Plugin Manager, input/completion/shell and surface catalog |
| `architecture/overlay-focus.md` | contributors | Managed-overlay/focus authority map, synchronous reentrancy, X056 focus stamps, modal ownership, workspace screen leases, optional seat tenants and §7 regression checklist |
| `architecture/transcript.md` | contributors | Client-local transcript disclosure, canonical structure, Surfaced Context/Work boundaries, search reveal/source-cell proof, visuals/images and fullscreen geometry epochs |
| `architecture/terminal-output.md` | contributors | Untrusted-text sanitization policies, SGR whitelist, trusted OSC channels and Kitty/SIXEL graphics ownership |
| `architecture/input-and-keys.md` | contributors | Keybinding pipeline, input routing ladder, user overrides, diagnostics and input-history recall/`Ctrl+R` search |
| `architecture/design-language.md` | contributors/reviewers | Frozen Owner visual decisions (D1–D17), role→token hierarchy, EAW glyph safety, degradation ladder, search tokens, reuse map and PR visual checklist |

### `extensions/` — public extension contracts

| Path | Audience | What it owns |
|---|---|---|
| `extensions/tiers.md` | plugin authors | The three public tiers and their compatibility policy |
| `extensions/stable.md` | plugin authors | The Stable v2 public API contract and examples |
| `extensions/advanced.md` | plugin authors | The Advanced-tier author guide |
| `extensions/unstable.md` | plugin authors | The Unstable-tier API and its safety/preemption behavior |
| `extensions/authoring.md` | plugin authors | Tier-selection guidance and general authoring practice |

### `tsp/` — Tern Surface Protocol product boundary (`<= 30 KiB` each)

| Path | Audience | What it owns |
|---|---|---|
| `tsp/overview.md` | TSP contributors | TSP product boundary, one projection chain, capability admission and verification entry points |
| `tsp/foundation.md` | TSP contributors | SDK/client/app authority split, bounded reader lifecycle, focus/event admission, layout/media policy and evidence tiers |
| `tsp/surfaces.md` | TSP contributors | Consolidated native TSP surface contracts: Model Selection, Preset Selection, Session Browser and Work Hub |

### `guides/` — reusable contributor and operator procedures

| Path | Audience | What it owns |
|---|---|---|
| `guides/development.md` | contributors | Worktree policy, mise toolchain, npm/source DSH modes, isolated profiles, doctor/bootstrap and build diagnosis |
| `guides/planning-and-review.md` | contributors/reviewers | Investigation, executable planning, authority/lifecycle design, deterministic entry gates, plan drift, independent code review, `REVIEW_ROUND_GATE`, and PR vs stage closure |
| `guides/releasing.md` | ops | Versioning, bilingual changelog/README metadata, verification, tag and publication procedure |
| `guides/testing.md` | contributors/reviewers | Test-tree ownership, execution types, evidence/observation standards, qualification anti-patterns, necessity adjudication, runnable lanes, and objective static guards |
| `guides/tmux-testing.md` | contributors | When/how to verify in tmux, capture flow, Focus-replay and measurement procedures |
| `guides/tsp-design.md` | TSP contributors | TSP design-before-components methodology, three-axis capability verification, design freeze, composite event admission, visual quality, and net-benefit acceptance |
| `guides/tern-pane-testing.md` | TSP contributors | Real Tern-pane harness vs headless evidence, run conditions, appearance/theme switch and visibility oracle |
| `guides/tern-gui-testing.md` | TSP contributors | Real Tern GUI-window lane, native window/appearance switch, injected input and client `a11y` tree |

## Source-of-truth boundaries

- **Behavior:** `src/**` plus its tests prove what the product does.
- **Allowed Host couplings:** `scripts/client-boundary-baseline.json` and `scripts/client-boundary-gate.mjs`.
- **Architecture placement:** `scripts/source-root-baseline.json` and `scripts/application-architecture-gate.mjs`.
- **Versions & compatibility:** `package.json`, `src/dsh-compat-matrix.json`, `test/compat/dsh-mode.json`, `test/compat/dsh-source.json`, and release notes.
- **Stage/task progress:** GitHub Issues and PRs.
- **Generated inventories:** `mise exec -- pnpm generate:pi-divergences` and its JSON ledgers.

## Verification

Run `node scripts/docs-gate.mjs` (also part of `mise run check`) to verify index completeness, local Markdown links, and the `30 KiB` internal contract doc ceiling.
