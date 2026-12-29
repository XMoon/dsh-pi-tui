# pi-tui divergence ledger

> Generated from `packages/pi-tui/vendor-divergences.json` (schema v2). Do not hand-edit this report; change the structured ledger and run `pnpm generate:pi-divergences`.
>
> The ledger records current consumers, structural and behavioral dependencies, semantic upstream comparison, and evidence required before a divergence can be retired.

## Baseline

- Upstream repository: `earendil-works/pi`
- Package: `packages/tui`
- Tag: `v1.12.0`
- Pinned commit: `145f6b3a1f9239e82e587ad60a17290227ae1b55`

## Audit snapshot

- Audited local source commit: `e55bb2e0acefbf3b11e8473a19a1e93d404e1e0a`
- Branch audited: `chore/pi-tui-v1.12.0-revendor`
- Audit date: `2026-12-29`
- Upstream reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Kimi reference snapshot: `MoonshotAI/kimi-code@9e881528a89945a373002b0b229f91735e8f2c4f`
- Snapshot policy: Reference snapshots and auditedSourceCommit are audit evidence, not continuous views of repository HEAD. Refresh them only during an explicit re-vendor, divergence re-audit, retirement evaluation, or upstream-equivalence review.

- v1.1.0 diff-first re-vendor: froze the fork base commit, produced the U0->local, U0->U1 and local-test diffs, built a hunk-level conflict matrix for every local hunk, constructed the candidate from the Earendil v1.1.0 tree and transplanted the local hunks with a per-file three-way merge, then reconciled each conflict against the upstream implementation and its callers.
- Every ACTIVE record was re-verified as a contract at v1.1.0: its local hunk is still present in the candidate source, its upstream comparison still holds against the pinned v1.1.0 tree, and its guarding test still covers the behavior.
- Historical records (ABSORBED_UPSTREAM, MOVED_TO_HOST, SUPERSEDED, REMOVED_UNUSED) were re-pinned to the new baseline for gate consistency but were not re-applied; none was resurrected.
- Host-visible API changes were migrated with the minimum edit: TuiApp queries the fork's queryTerminalColors and derives the initial scheme from the reported background (upstream removed the DSR 996 probe), and the Host test/bench terminal fakes implement the new Terminal.setProgramStatus interface without ever driving it.
- Validated against the immutable source snapshot recorded in verification.auditedSourceCommit.
- Post-PR272 DIV retirement audit (PR A): X027 and X049 were retired by product decision, their fork hunks deleted and packages/pi-tui/src/autocomplete.ts plus src/alt-screen-search.ts restored to the pinned v1.1.0 blobs byte-for-byte; both records describe the post-retirement reality, including the deliberate loss of the retired local behavior.
- Post-PR272 DIV retirement audit (PR B): X038 was retired by product decision — src/paste-burst.ts deleted, the Editor paste-burst state/option/setter/feeds and the Enter-suppression branch removed — and the record describes the post-retirement reality, including the deliberate loss of the lost-marker paste fallback; true bracketed paste and X037 submit remapping stay intact.
- Post-PR272 DIV retirement audit (PR C): X057 was retired by product decision — the dedicated expanded-user tail control row (its hit slot, height rule, mount branch and renderer), the painted-frame copyBlankRows cache and the fork copy-source seam were deleted together — and the record describes the post-retirement reality, including the deliberate loss of the tail label and its copy filter.
- v1.5.0 diff-first re-vendor: froze main at 41e2c1a31eb41526cbd2b969f60cd8ff8b3c8d6a, extracted the exact U0 (v1.1.0, abe508e1b89912adde45528136c3221eb69acdd7) and U1 (v1.5.0, f9a26365568127461c47a07a37dcb42c140a3ac5) trees from the upstream Git checkout, ran a per-file `git merge-file -p --diff3 U1 U0 L` for all 16 bilateral source files, classified every local source hunk (KEEP_AUTO / KEEP_RECONCILE / REMOVE_HISTORICAL / RETIRE_CANDIDATE), and reconciled the textual conflicts against the upstream implementation, the fork contract and its callers.
- Every source-active record was re-verified at v1.5.0 against the extracted U1 tree: its local hunk is present in the candidate source, its upstream comparison was re-run against v1.5.0, and its listed guarding tests pass on the candidate (fork package lane and the Host product lane).
- X031 was superseded by an explicit Owner product decision: the fork CjkBoundaryUrlTokenizer and its balanced-full-width-parenthesis rule were deleted, the official v1.5.0 MarkdownTokenizer bare-URL punctuation boundary is the sole policy, and the intentionally changed visible behavior is recorded instead of claiming semantic equivalence.
- Host compatibility was migrated with the minimum edits: synchronous Terminal.restoreOnExit forwarding in the two graphics facades, the derived Frame viewport-capture getter, the Host SearchablePicker page-key ownership flag, and marked-cjk-friendly as a root runtime dependency of the bundled fork.
- PR 1 pre-revendor DIV retirement audit on pinned v1.5.0: retired X014 (layout maxWidthCache), X024 (line-head 1-3 space strip), X042/X061/X062 and the SettingsList portion of X007; deleted zero-caller TuiApp.openSettings, SettingsListRowHandle, SettingsListOpenOptions and settingsListTheme; moved RowBudgetAware to Host src/tui/components/frame.ts; restored packages/pi-tui/src/components/settings-list.ts byte-identical to f9a26365; migrated generic overlay tests to app.openPicker; and regenerated DIVERGENCES.md.
- v1.12.0 diff-first re-vendor PR 2: extracted the exact U0 (v1.5.0, f9a26365568127461c47a07a37dcb42c140a3ac5) and U1 (v1.12.0, 145f6b3a1f9239e82e587ad60a17290227ae1b55) trees from the upstream Git checkout, ran a per-file `git merge-file -p --diff3 U1 U0 L` for every bilateral source/test file, and reconciled each conflict by hand against the upstream implementation, the fork contracts and their real callers (ChildLines/X081/X051/X018/X032, hideImagesUnderOverlay/X077/X080, TuiMainScreen 6-step prepareFrame with X009/X033/X035/X073/X078/#12597, Editor X004B/X050/X063/X064, Markdown X076/#12045, and the Host readonly string[] consumers).
- X035 Entry Gate executed before freezing main-screen source: 9 Latin-square paired rounds across all 11 X035_WORKLOADS via scripts/bench/div-cache-ab.mts with isolated Candidate A (U1 #12991 prepareFrame only) and Candidate B (+ thin viewport-row reuse in Step 6) dist/index.mjs snapshots. All 11 workloads produced identical 32-bit FNV terminal write-stream hashes; the 100%-dirty control median ratio was 1.0006x inside [0.95x, 1.05x]; x035-corpus-wide U1_ONLY/U1_PLUS_VIEWPORT ratio was 1.1408x with sign test 9/9 (>1.10x), so Path B was taken. The temporary temp/x035-ab/ snapshots and raw results were deleted after recording the medians/sign tests/hashes here and in the PR.
- v1.12.0 ledger refresh: re-pinned all 82 records to 145f6b3a, retired X030 and X039 as ABSORBED_UPSTREAM and X040 as SUPERSEDED to U1 Input.setValue, kept X035 ACTIVE with the Entry Gate Path B evidence and dropped its asciiVisibleWidthEarlyExit helper, shrank X080.files to src/tui-alt-screen.ts after delegating main-screen iTerm2 overlay preemption to U1 #12109 hideImagesUnderOverlay, and refreshed the X077/X050/X004B/X064/X052/X076 audit notes plus drifted Host/test paths.
- Host compatibility under U1 #11968 view-only scroll reuse: JobInspectorPanel now requests a content render from its effective-viewport-move callbacks so the Job follow/pressed chrome stays synchronized with wheel/manual scrolling; no fork divergence was added, and all existing Host Job Output and Job Inspector tests pass on the final candidate.
- External final-review fixes at e55bb2e0acefbf3b11e8473a19a1e93d404e1e0a: moved X051 liveFocusedChild invalidation into Container[RENDER_CHILD_LINES] so nested plain containers observe direct children mutation; fixed #12045 image hard-break split metadata so only image split rows become layout and trailing text keeps copyable content spans; aligned Markdown proof hidden-link detection with resolveLink/defaultLinkUrl and showLinkUrls; preserved X078 previousKittyRows prefix symmetry in commitMergedFrame; added three regression tests.

## Audit rules

- Do not mark a record unused until vendor-internal, inheritance/structural, host, public/extension, behavioral, and test/runtime ownership have all been audited.
- `YES` means semantic equivalence, not merely a matching symbol or a closed issue. `PARTIAL` and `NO` cannot be absorbed.
- Every record has explicit dependency classes. An empty class means absence was audited, not that the audit was skipped.
- Active records have retirement conditions. Non-active records retain retirement evidence; removed records must have no dependency evidence left.
- Source coverage remains enforced by `pnpm gate:pi-vendor-diff --strict`; schema, retirement rules, and report drift are enforced by `pnpm gate:pi-divergence-ledger`.

## Category definitions

- `HARD_HOST_API`: A vendor API required by host routing, lifecycle, terminal, or process ownership.
- `PUBLIC_COMPONENT_CONTRACT`: A component method or shape observable by package consumers or host adapters.
- `LOCAL_UX`: A product interaction behavior retained for DSH UX rather than generic upstream parity.
- `BUGFIX_MISSING_UPSTREAM`: A correctness or robustness fix absent from the pinned upstream behavior.
- `PERF_HOST_DEPENDENT`: A measured render, layout, allocation, or workload performance contract.
- `PACKAGING`: A package shell, build, export, native-module, or artifact-resolution contract.

## Gate policy

- sourceCoverage: Every changed packages/pi-tui/src TypeScript file must be covered by a source-active ledger record.
- staleActive: Source-active records whose listed source files all match the pinned baseline warn by default and fail in strict mode.
- historicalRecords: ABSORBED_UPSTREAM, MOVED_TO_HOST, SUPERSEDED, and REMOVED_UNUSED records remain auditable but do not provide source coverage; REDUNDANT_SHIM remains source-active until its atomic replacement is proven.
- packagingPaths: Non-src paths such as X025 remain registered in the ledger and are ignored by the src-only diff walk.
- referenceSnapshotPolicy: Reference snapshots and auditedSourceCommit are audit evidence, not continuous views of repository HEAD. Refresh them only during an explicit re-vendor, divergence re-audit, retirement evaluation, or upstream-equivalence review.
- Upstream resolution:
  - PI_UPSTREAM_REPO checkout containing the pinned commit
  - known local ~/project/pi checkout
  - codeload tarball fallback via PI_UPSTREAM_TARBALL or PI_UPSTREAM_CURL

## Host relocation audit

- `DROPPED`: `X013` — No known in-repo vendor, host, public, or behavioral consumer remains; external use of this private package behavior is unverified. The host busy indicator is WorkingIndicator.
- `MOVED_TO_HOST`: `X001`, `X002`, `X041` — The DSH searchable picker behavior moved to the Host-owned src/tui/pickers/searchable-picker.ts SearchablePicker (guarded by test/tui/searchable-picker.vitest.ts); the vendored SelectList is restored to the pinned upstream baseline.
- `NOT_MOVABLE`: `X004A`, `X004B`, `X005`, `X006`, `X007`, `X008`, `X009`, `X010`, `X016`, `X018`, `X020`, `X021`, `X022`, `X023`, `X025`, `X027`, `X028`, `X029`, `X031`, `X032`, `X033`, `X034`, `X035`, `X036`, `X037`, `X038`, `X043`, `X044`, `X045`, `X046`, `X047` — The behavior is vendor-internal, terminal-owned, protocol-owned, performance-owned, or requires metadata unavailable at a host wrapper boundary.
- `UPSTREAM_LEVER`: `X005`, `X006`, `X007`, `X008`, `X016`, `X021`, `X033`, `X035`, `X048`, `X049`, `X050`, `X051` — Generic improvements may be proposed upstream; an upstream issue or similar implementation is not absorption evidence.
- `SUPERSEDED`: `X012`, `X019`, `X040` — X012's explicit fuzzy tie-break is redundant under the supported stable-sort runtime contract; X019's Text no-op dispose shim is replaced by Loader-owned X007 cleanup without a base super call. X040 is superseded by U1 Input.setValue end-placement + undo-step semantics (the unexported preserve option was removed).
- `ABSORBED_UPSTREAM`: `X011`, `X030`, `X039` — Upstream absorbed X011 (Input prompt clipping), X030 (decodePrintableKey root export) and X039 (WIDTH_CACHE_SIZE 4096) by v1.12.0; direct fork regressions guard the absorbed behavior and no fork hunk remains.
- `NOT_MOVABLE`: `X048` — Input prompt mouse click geometry is a public component contract inside the vendored fork; a host wrapper cannot equivalently fix the Input's own coordinate mapping, and the fix depends on visibleWidth(this.prompt) which is vendor-internal.
- `NOT_MOVABLE`: `X049` — AltScreenSearchComponent owns its PRIVATE query Input; the host cannot reach or rewire that Input, so the mouse-forwarding seam must live inside the vendored fork's alt-screen search component.
- `NOT_MOVABLE`: `X050` — Editor visual-line/wrapped-segment cursor mapping and slash-autocomplete click-submit are internal Editor semantics (two distinct bugs confirmed against the pinned v1.1.0 baseline); they cannot be reproduced through the public Editor surface from a host wrapper.
- `NOT_MOVABLE`: `X051`, `X052` — Container/Box focus-ownership and input/key-release forwarding is a public component/framework contract inside the vendored fork (the TUI routes keyboard to the focused component and filters key releases by wantsKeyRelease); a host wrapper cannot change how the fork's own focus model resolves overlay roots. X052: SelectList mouse hit-testing is a public built-in component contract inside the vendored fork (setFilter/setSelectedIndex + mouse click are documented capabilities); a host wrapper cannot change how the fork's own component resolves a press/click against its rows, and the fix depends on render-time row identity which is vendor-internal.
- `NOT_MOVABLE`: `X053` — Input cursor placement and viewport origin are internal Input state; a host wrapper cannot set the cursor or read the render-time viewport without a fork seam, and the masked display must align with the SAME viewport the Input renders.
- `NOT_MOVABLE`: `X054` — The host has no public entry point after the layout pass (a render probe runs during the measurement pass and would commit a cross-frame mix); the frame-completion boundary and the painted-box query must live in the fork.
- `MOVED_TO_HOST`: `X042` — RowBudgetAware moved to Host owner src/tui/components/frame.ts; SettingsList focus/submenu propagation had zero Host consumers and the upstream component is restored.
- `DROPPED`: `X014` — The per-frame maxWidthCache was removed after measured 0 cache-serviceable calls per frame; measureWidth matches pinned upstream.
- `DROPPED`: `X061`, `X062` — Structured value parts and searchText had zero production callers; settings-list.ts is restored byte-identical to pinned upstream.
- `SUPERSEDED`: `X024` — X081 selectionCopy:'logical' owns transcript logical copy; non-logical AltScreen selection copies upstream verbatim without the 1-3 space strip.

## Removed or superseded legacy surfaces

- `inlineSlashTrigger and inline-slash helpers` — `PRODUCT_DECISION`: The host uses explicit, context-gated Tab completion; the old opt-in inline dropdown is not part of DSH UX.
- `setHistoryFilter` — `PRODUCT_DECISION`: DSH recall is mode-agnostic by design; shell-mode history filtering is a separate parity feature.
- `setText preservePasteRegistry option` — `SUPERSEDED`: X023 canonical staging prunes surviving markers and releases vanished entries without a manual opt-in flag.
- `AutocompleteProvider additionalBasePaths` — `NO_HOST_CONSUMER`: MentionProvider owns multi-root fan-out through HostFilePort rather than the old provider option.
- `inlineSkill Enter carve-out` — `PRODUCT_DECISION`: DSH has no mid-prompt inline-skill token; slash commands submit on Enter.
- `getLayoutRoot` — `NO_CONSUMER`: No vendor or host call path was found.
- `WIDTH_CACHE_SIZE 512` — `ABSORBED_UPSTREAM`: Upstream v1.12.0 raised WIDTH_CACHE_SIZE to 4096 identically; local X039 is ABSORBED_UPSTREAM and the stale 512 restore entry is retired.

## Summary

- Records: 82
- Statuses: `ABSORBED_UPSTREAM`: 6, `ACTIVE`: 57, `MOVED_TO_HOST`: 4, `REMOVED_UNUSED`: 9, `SUPERSEDED`: 6

| ID | Status | Risk | Categories | Upstream equivalence |
| --- | --- | --- | --- | --- |
| X001 | MOVED_TO_HOST | HIGH | HARD_HOST_API, PUBLIC_COMPONENT_CONTRACT | NO |
| X002 | MOVED_TO_HOST | HIGH | HARD_HOST_API | NO |
| X003 | REMOVED_UNUSED | HIGH | BUGFIX_MISSING_UPSTREAM | YES |
| X004A | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X004B | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X005 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | PARTIAL |
| X006 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X007 | ACTIVE | CRITICAL | HARD_HOST_API, PUBLIC_COMPONENT_CONTRACT | NO |
| X008 | SUPERSEDED | HIGH | BUGFIX_MISSING_UPSTREAM | YES |
| X009 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X010 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X011 | ABSORBED_UPSTREAM | MEDIUM | BUGFIX_MISSING_UPSTREAM | YES |
| X012 | SUPERSEDED | LOW | BUGFIX_MISSING_UPSTREAM | YES |
| X013 | REMOVED_UNUSED | MEDIUM | BUGFIX_MISSING_UPSTREAM | YES |
| X014 | REMOVED_UNUSED | MEDIUM | PERF_HOST_DEPENDENT | NO |
| X015 | ABSORBED_UPSTREAM | LOW | BUGFIX_MISSING_UPSTREAM | YES |
| X016 | ACTIVE | CRITICAL | BUGFIX_MISSING_UPSTREAM | NO |
| X017 | ABSORBED_UPSTREAM | LOW | LOCAL_UX | YES |
| X018 | ACTIVE | HIGH | HARD_HOST_API | NO |
| X019 | SUPERSEDED | HIGH | HARD_HOST_API, PUBLIC_COMPONENT_CONTRACT | PARTIAL |
| X020 | ACTIVE | HIGH | HARD_HOST_API | NO |
| X021 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | PARTIAL |
| X022 | ACTIVE | HIGH | HARD_HOST_API | NO |
| X023 | ACTIVE | CRITICAL | HARD_HOST_API, PUBLIC_COMPONENT_CONTRACT | NO |
| X024 | SUPERSEDED | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X025 | ACTIVE | HIGH | PACKAGING | NO |
| X026 | ABSORBED_UPSTREAM | MEDIUM | HARD_HOST_API | YES |
| X027 | REMOVED_UNUSED | MEDIUM | BUGFIX_MISSING_UPSTREAM | YES |
| X028 | ACTIVE | CRITICAL | HARD_HOST_API | NO |
| X029 | ACTIVE | HIGH | HARD_HOST_API | NO |
| X030 | ABSORBED_UPSTREAM | HIGH | HARD_HOST_API | YES |
| X031 | SUPERSEDED | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X032 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X033 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X034 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X035 | ACTIVE | HIGH | PERF_HOST_DEPENDENT | NO |
| X036 | ACTIVE | HIGH | HARD_HOST_API | NO |
| X037 | ACTIVE | CRITICAL | HARD_HOST_API, PUBLIC_COMPONENT_CONTRACT | NO |
| X038 | REMOVED_UNUSED | HIGH | BUGFIX_MISSING_UPSTREAM | YES |
| X039 | ABSORBED_UPSTREAM | MEDIUM | PERF_HOST_DEPENDENT | YES |
| X040 | SUPERSEDED | HIGH | PUBLIC_COMPONENT_CONTRACT | YES |
| X041 | MOVED_TO_HOST | HIGH | HARD_HOST_API, PUBLIC_COMPONENT_CONTRACT | NO |
| X042 | MOVED_TO_HOST | HIGH | PUBLIC_COMPONENT_CONTRACT | NO |
| X043 | ACTIVE | CRITICAL | HARD_HOST_API | NO |
| X044 | ACTIVE | HIGH | HARD_HOST_API | NO |
| X045 | ACTIVE | CRITICAL | HARD_HOST_API | NO |
| X046 | ACTIVE | CRITICAL | HARD_HOST_API | NO |
| X047 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X048 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X049 | REMOVED_UNUSED | MEDIUM | BUGFIX_MISSING_UPSTREAM | YES |
| X050 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X051 | ACTIVE | MEDIUM | PUBLIC_COMPONENT_CONTRACT | NO |
| X052 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X053 | ACTIVE | LOW | PUBLIC_COMPONENT_CONTRACT | NO |
| X054 | ACTIVE | LOW | PUBLIC_COMPONENT_CONTRACT | NO |
| X055 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM, LOCAL_UX | NO |
| X056 | ACTIVE | MEDIUM | PUBLIC_COMPONENT_CONTRACT | NO |
| X057 | REMOVED_UNUSED | LOW | PUBLIC_COMPONENT_CONTRACT | YES |
| X058 | ACTIVE | MEDIUM | LOCAL_UX | NO |
| X059 | ACTIVE | MEDIUM | HARD_HOST_API | NO |
| X060 | ACTIVE | MEDIUM | HARD_HOST_API | NO |
| X061 | REMOVED_UNUSED | MEDIUM | PUBLIC_COMPONENT_CONTRACT, BUGFIX_MISSING_UPSTREAM | NO |
| X062 | REMOVED_UNUSED | MEDIUM | PUBLIC_COMPONENT_CONTRACT, BUGFIX_MISSING_UPSTREAM | NO |
| X063 | ACTIVE | MEDIUM | HARD_HOST_API | NO |
| X064 | ACTIVE | MEDIUM | HARD_HOST_API | NO |
| X065 | ACTIVE | LOW | HARD_HOST_API | NO |
| X066 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X067 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X068 | ACTIVE | MEDIUM | LOCAL_UX | NO |
| X069 | ACTIVE | LOW | BUGFIX_MISSING_UPSTREAM | NO |
| X070 | ACTIVE | MEDIUM | HARD_HOST_API | NO |
| X071 | ACTIVE | MEDIUM | HARD_HOST_API | NO |
| X072 | ACTIVE | MEDIUM | HARD_HOST_API | NO |
| X073 | ACTIVE | HIGH | HARD_HOST_API | NO |
| X074 | ACTIVE | HIGH | HARD_HOST_API | NO |
| X075 | ACTIVE | MEDIUM | HARD_HOST_API | NO |
| X076 | ACTIVE | HIGH | PUBLIC_COMPONENT_CONTRACT | NO |
| X077 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X078 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X079 | ACTIVE | MEDIUM | BUGFIX_MISSING_UPSTREAM | NO |
| X080 | ACTIVE | HIGH | BUGFIX_MISSING_UPSTREAM | NO |
| X081 | ACTIVE | HIGH | LOCAL_UX | NO |

## Divergences

### X001 — SelectList searchable/grouped picker

- Status: `MOVED_TO_HOST`
- Category: `HARD_HOST_API`, `PUBLIC_COMPONENT_CONTRACT`
- Risk: `HIGH`
- Files: `src/components/select-list.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host needs searchable, grouped, pageable, and responsively bounded pickers while a picker is live. Upstream 0.84.4 only provides the basic value list and cannot preserve this host state.

#### Changed surface

- SelectListOptions search/header/no-match settings
- SelectItem groups and group-header rendering
- substring filtering, PageUp/PageDown, setMaxRows, and zero-match navigation

#### Dependency map

**Vendor internal**
- SelectList filtering, selection movement, group headers, and render budget share the active query and visible-window state.
- Audit note: The search Input and list navigation are coupled inside the component.

**Inheritance / structural**
- None found (audited).
- Audit note: No subclass or super edge for the searchable semantics was found; Focusable forwarding is recorded separately under X042.

**Host**
- src/tui-app.ts openPicker and categorized picker rebuild (now Host SearchablePicker)
- src/tui/commands/sessions.ts session picker via the TuiApp picker surface (PickerItem/PickerCategory; no direct SelectList import)
- src/tui/pickers/model-picker.ts /model ModelPicker (provider-grouped inline-effort model list via the Host SearchablePicker)
- advanced ui.select picker adapter
- Audit note: The Host consumers exercise query, grouping, dynamic rows, and row budgets through TuiApp.openPicker/openCategorizedPicker, which now construct the Host SearchablePicker, and through src/tui/pickers/model-picker.ts (which constructs SearchablePicker directly for the /model provider-grouped model list (with an inline per-model effort)); the footer configurator remains a host-owned SettingsList/Input flow, not an X001 consumer. The vendor Editor's autocomplete construction is upstream-compatible and is not counted as a consumer of the extended semantics.

**Public / extension**
- Advanced ui.select and picker adapter contracts expose the searchable picker behavior to host-owned integrations.
- Audit note: The package root exports SelectList as a public component.

**Behavioral coupling**
- query preservation across setItems and category changes
- group headers and descriptions consume the same row budget
- zero-result navigation is a no-op while search input remains usable
- vendor Editor autocomplete uses only the upstream-compatible basic SelectList shape and does not prove dependency on search/group/setItems/filter semantics
- Audit note: A type-compatible upstream list would still change host picker navigation and query behavior, even though the vendor Editor's basic autocomplete path would remain type-compatible.

#### Guarding tests

- test/tui/searchable-picker.vitest.ts: search, groups, paging, setFilter, and zero-match navigation
- test/tui/model-picker.vitest.ts: /model model list exercises SearchablePicker search, grouping, identity selection, row budget, and the immediate loading/in-place hydration lifecycle
- test/app/session-picker-loading.vitest.ts and picker integration coverage
- test/session-categories.test.ts: categorized picker query carry
- test/sessions.test.ts: PickerHandle.setItems and initialQuery
- test/integration/advanced-broker.vitest.ts: mounted ui.select selection, cancellation, abort and owner unload; test/extension/advanced-cordis-lifecycle.vitest.ts: imperative UI without a mounted surface settles immediately

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/select-list.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Both the pinned baseline and the audited upstream reference SelectList do not provide the host's combined search, grouping, dynamic setItems, and row-budget contract; Kimi's SearchableList is a separate state-object design, not an upstream equivalent.

#### Retirement conditions

- Provide a semantically equivalent upstream searchable/grouped list, or complete a host-owned picker migration covering query, grouping, dynamic rows, selection identity, paging, and advanced ui.select behavior.
- Run host picker, extension surface, narrow-budget, and zero-result interaction tests after the migration.

#### Replacement mapping

- SelectList search/group/page/row-budget behavior -> Host owner src/tui/pickers/searchable-picker.ts SearchablePicker -> guarded by test/tui/searchable-picker.vitest.ts
- TuiApp openPicker/categorized picker -> Host SearchablePicker API -> existing PickerHandle remains the Host-facing adapter
- advanced ui.select -> TuiApp.openPicker -> SearchablePicker -> advanced broker/lifecycle tests

#### Retirement evidence

- packages/pi-tui/src/components/select-list.ts restored byte-identical to pinned upstream b79e4cc (diff empty)
- test/tui/searchable-picker.vitest.ts green: search, groups, page keys, zero-match navigation, row budget
- test/app/session-picker-loading.vitest.ts, test/session-categories.test.ts, test/sessions.test.ts, test/integration/advanced-broker.vitest.ts, test/extension/advanced-cordis-lifecycle.vitest.ts green
- fork typecheck/test/build, surface compat, divergence ledger, strict vendor diff, root build/typecheck/test:bundle green

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Relocated to the Host-owned SearchablePicker (src/tui/pickers/searchable-picker.ts) with the vendored SelectList restored to the pinned upstream baseline; the fork no longer carries this divergence.

### X002 — SelectList setItems selection/search preservation

- Status: `MOVED_TO_HOST`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/components/select-list.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Open host pickers receive asynchronously enriched rows and must refresh without losing the active query or a surviving selected value.

#### Changed surface

- setItems(items) replaces rows while preserving a surviving selection by value
- setItems reapplies the canonical active filter and recalculates the visible window

#### Dependency map

**Vendor internal**
- setItems calls the same filter and selection-window logic used by keyboard navigation.
- Audit note: The replacement operation is not an isolated setter.

**Inheritance / structural**
- None found (audited).
- Audit note: No inheritance edge was found for setItems.

**Host**
- src/tui-app.ts session and categorized SearchablePicker refreshes
- src/tui/commands/sessions.ts asynchronous session-title enrichment
- Audit note: Host updates session/category rows while overlays remain mounted; the model picker is SettingsList-owned and is not counted as an X002 SelectList consumer.

**Public / extension**
- SearchablePicker.setItems is the Host dynamic-row API (via the TuiApp PickerHandle); the restored vendored SelectList no longer exposes setItems.
- Audit note: The host PickerHandle dynamic-row API lives in src/tui-app.ts, not the extension AdvancedSelectOptions contract.

**Behavioral coupling**
- selection-by-value survives row enrichment
- active query survives replacement
- zero-match and group-header layout remain bounded
- Audit note: Restoring upstream loses state during a live refresh even when types still pass.

#### Guarding tests

- test/tui/searchable-picker.vitest.ts: setItems and selected-by-value/search preservation
- test/app/session-picker-loading.vitest.ts: asynchronous title refresh/query preservation
- test/sessions.test.ts: setItems with default selection
- test/tui/searchable-picker.vitest.ts covers the moved-selection refresh regression (non-default selected row during enrichment)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/select-list.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream 0.84.4 has no setItems operation with query and selection preservation; the audited upstream reference list still does not provide this contract.

#### Retirement conditions

- Retire only together with X001/X041 after a replacement preserves query, selection identity, row enrichment, grouping, and all picker interaction tests.

#### Replacement mapping

- SelectList.setItems query/selection preservation -> SearchablePicker.setItems -> test/tui/searchable-picker.vitest.ts
- session picker enrichment refresh -> TuiApp PickerHandle.setItems -> SearchablePicker.setItems -> test/app/session-picker-loading.vitest.ts and test/sessions.test.ts

#### Retirement evidence

- packages/pi-tui/src/components/select-list.ts restored byte-identical to pinned upstream b79e4cc (diff empty)
- test/tui/searchable-picker.vitest.ts green: setItems re-applies the canonical query and preserves a surviving selected value; removed-value fallback covered
- dynamic session enrichment integration tests green
- fork typecheck/test/build, surface compat, divergence ledger, strict vendor diff, root build/typecheck/test:bundle green

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Relocated to the Host-owned SearchablePicker.setItems; the moved-selection regression is now covered by test/tui/searchable-picker.vitest.ts.

### X003 — Editor multi-line insert cursor

- Status: `REMOVED_UNUSED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The former patch wrote a grapheme count into a code-unit cursor field. That could split supplementary-plane graphemes on the next edit, so the pinned upstream code-unit end is the correct behavior.

#### Changed surface

- Former multi-line insert cursor assignment; no local patch remains

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: The former assignment is absent; editor cursor state uses the upstream code-unit representation.

**Inheritance / structural**
- None found (audited).
- Audit note: No structural consumer of the removed assignment exists.

**Host**
- None found (audited).
- Audit note: Host uses the surviving Editor cursor contract, not the removed behavior.

**Public / extension**
- None found (audited).
- Audit note: No public or extension contract requires the defective cursor count.

**Behavioral coupling**
- None found (audited).
- Audit note: The old behavior was document-corrupting rather than a supported behavior.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: supplementary-plane and ZWJ cursor preservation after multi-line insert

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The upstream code-unit cursor assignment is the safe behavior; reapplying the old grapheme-count patch is not semantically equivalent to the editor's cursor representation.

#### Retirement conditions

- Keep the upstream implementation and retain the supplementary-plane regression test; never reintroduce the old patch during a re-vendor.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- The pinned baseline and the audited reference snapshots retain the upstream code-unit assignment.
- Deletion experiment was the 2026-09 re-vendor itself: the ZWJ regression passes with the patch absent.
- Gate evidence: fork typecheck, fork tests, generated-ledger validation, and strict source-diff coverage pass with the record retired.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Historical removed record rechecked. The absence is intentional and protects the editor's code-unit cursor invariant.

### X004A — Editor bounded paste registry

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Large bracketed pastes must not retain an unbounded duplicate registry in memory. Pastes beyond 256 KiB are inserted inline instead of adding another expandable marker.

#### Changed surface

- MAX_PASTE_STORED_CHARS bounded paste-marker admission
- oversize paste fallback inserts ordinary multiline text

#### Dependency map

**Vendor internal**
- Editor insertion, marker expansion, deletion, clear, and registry pruning share paste-entry ownership.
- Audit note: The registry is editor-internal state with multiple mutation paths.

**Inheritance / structural**
- None found (audited).
- Audit note: No subclass or override edge was found for registry admission.

**Host**
- Host editor receives terminal paste data through the Editor paste path.
- Audit note: No host wrapper can enforce the marker memory bound after the fork accepts the paste.

**Public / extension**
- Public Editor paste behavior and expanded-text access depend on bounded marker semantics.
- Audit note: The registry is not directly exposed, but its expansion behavior is.

**Behavioral coupling**
- oversize (>256 KiB) marker-registry storage and admission remain bounded
- oversize content is inserted inline and remains editable as text
- undo and marker expansion stay coherent
- Audit note: The direct cap fixture uses 300 KiB; removing the bound creates a memory-risk regression without a type error.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: oversize 300 KiB paste inline expansion and undo behavior
- test/extension/editor-registry.vitest.ts: host replacement and marker ownership

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Both the pinned baseline and the audited upstream reference Editor stores every accepted paste; neither provides the local admission cap and inline fallback.

#### Retirement conditions

- Retire only when upstream or the editor owner provides an equivalent bounded paste policy with the same marker, undo, and large-input behavior.
- Run memory-sensitive registry and host replacement tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the registry is consumed by editor internals and by the expanded-draft handoff. No host-only relocation is available.

### X004B — Editor shallow undo snapshots

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/components/editor.ts`, `src/undo-stack.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Editor snapshots already detach their mutable containers. UndoStack must retain that detached snapshot rather than structured-cloning the entire document again on every edit.

#### Changed surface

- pushUndoSnapshot shallow-copies lines and paste entries
- UndoStack.push stores the already-detached snapshot without structuredClone and enforces UNDO_STACK_LIMIT=1000 FIFO eviction, returning the evicted snapshot for Editor image-ref cleanup

#### Dependency map

**Vendor internal**
- Editor pushUndoSnapshot and UndoStack.push jointly define snapshot ownership.
- Audit note: The performance fix spans both the producer and the stack.

**Inheritance / structural**
- None found (audited).
- Audit note: UndoStack has no subclass contract in the vendor or host.

**Host**
- Host editor undo/redo path handles large pasted documents.
- Audit note: The host cannot prevent a deep clone performed inside the fork.

**Public / extension**
- Editor undo and paste expansion remain public observable behavior.
- Audit note: Snapshot representation itself is private.

**Behavioral coupling**
- detached snapshots remain isolated from later edits
- large-paste undo avoids a second whole-document allocation
- Audit note: The optimization must not be replaced with shared mutable line arrays.

#### Guarding tests

- packages/pi-tui/test/undo-stack.test.ts: X004B caller-detached storage and FIFO eviction return value plus UNDO_STACK_LIMIT=1000
- packages/pi-tui/test/editor.test.ts: undo isolation, large-paste snapshot behavior and X064 eviction cleanup

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- packages/tui/src/undo-stack.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.12.0 UndoStack.push adds the 1000-step limit but still structuredClones every snapshot. The fork keeps caller-detached storage (no re-clone) and adopts the same UNDO_STACK_LIMIT=1000 FIFO limit, returning the evicted oldest snapshot so the Editor can release X064 image references.

#### Retirement conditions

- Retire only after upstream adopts detached snapshot ownership or a benchmarked replacement proves no large-document clone regression while preserving undo isolation.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Re-audited at v1.12.0: upstream #13059 added UNDO_STACK_LIMIT=1000 and FIFO drop with structuredClone. The fork keeps X004B caller-detached ownership, adopts the same 1000-entry bound, and returns the evicted snapshot from push so Editor.pushUndoSnapshot can remove its draft-image references (X064). Guarded by the standalone undo-stack.test.ts.

### X005 — Editor autocomplete latest-wins

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A provider that ignores AbortSignal must not block a newer completion request behind a never-settling older request. Request identity and text/cursor snapshots make completion commits latest-wins.

#### Changed surface

- requestId and text/cursor snapshot validation
- latest request can commit without awaiting a prior provider's settlement

#### Dependency map

**Vendor internal**
- Editor completion request, abort controller, dropdown state, and cursor mutation share request identity.
- Audit note: Stale completion callbacks can otherwise overwrite current text.

**Inheritance / structural**
- TuiEditor subclasses the vendor Editor and uses the protected autocomplete seam recorded in X044.
- Audit note: The request state is private but its lifecycle is observed by the host subclass.

**Host**
- src/tui/interaction/tui-editor.ts explicit and context-gated completion providers
- host active-screen repaint route for asynchronous completion commits
- Audit note: The host supplies providers that may ignore abort.

**Public / extension**
- Editor autocomplete provider callbacks are a public component integration surface.
- Audit note: Provider timing is an extension-facing behavioral contract.

**Behavioral coupling**
- never-settling old provider cannot stall a newer request
- stale text/cursor results are rejected
- async commit repaints the current screen
- Audit note: A serial promise chain is not semantically equivalent under hostile providers.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: never-settling provider latest-wins regression
- test/integration/autocomplete-active-screen-repaint.vitest.ts: current-screen repaint

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `PARTIAL`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The audited upstream reference has request identity checks but retains a serial autocomplete task chain; it has not been proven equivalent to the local never-settling latest-wins behavior or host repaint route.

#### Retirement conditions

- Upstream must make completion commits latest-wins even when an aborted provider never settles, with the same stale text/cursor fencing.
- Run provider, subclass, and active-screen repaint tests before removing the local path.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: The audited upstream reference source was inspected rather than inferred from issue status. The remaining serial task chain keeps equivalence PARTIAL.

### X006 — Word-forward skips punctuation at segment start

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/word-navigation.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Forward word navigation should cross leading punctuation at the next word-like segment instead of stopping without moving, including CJK-aware segmentation.

#### Changed surface

- wordForward segment-start punctuation branch

#### Dependency map

**Vendor internal**
- Editor Ctrl/Alt word-forward movement calls wordForward.
- Audit note: The helper is used inside the exported editor behavior.

**Inheritance / structural**
- None found (audited).
- Audit note: No inheritance or structural consumer found.

**Host**
- Host editor keybindings use the vendor word navigation helper.
- Audit note: The host does not reimplement cursor segmentation.

**Public / extension**
- Editor word navigation is observable through the public component input contract.
- Audit note: No direct helper export is required for the behavior to be public.

**Behavioral coupling**
- leading punctuation is crossed rather than producing a no-op
- custom and Intl segmenter word-like classifications remain respected
- Audit note: A similarly named upstream helper can differ at the cursor boundary.

#### Guarding tests

- packages/pi-tui/test/word-navigation.test.ts: leading punctuation with a custom segmenter
- packages/pi-tui/test/editor.test.ts: word movement integration

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/word-navigation.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Both the pinned baseline and the audited upstream reference stop before a leading punctuation segment in the audited case; the local helper deliberately advances past it.

#### Retirement conditions

- Retire only when upstream's wordForward has the same segment-start punctuation semantics and the cursor-boundary regression remains green.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Checked the helper and its editor call path; did not classify this as absorbed merely because upstream has a similarly named function.

### X007 — Component dispose lifecycle

- Status: `ACTIVE`
- Category: `HARD_HOST_API`, `PUBLIC_COMPONENT_CONTRACT`
- Risk: `CRITICAL`
- Files: `src/tui.ts`, `src/components/scroll-view.ts`, `src/components/loader.ts`, `src/components/box.ts`, `src/components/stack.ts`, `src/components/mouse-region.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host owns timers, callbacks, child components, submenu slots, and overlay leases. A single optional Component.dispose contract releases each resource exactly once across removal, hide, replacement, and final surface teardown.

#### Changed surface

- optional Component.dispose and idempotent Container disposal
- Container/Box/Stack child ownership and removal
- ScrollView timer/callback cleanup
- Loader and opt-in overlay disposal

#### Dependency map

**Vendor internal**
- Container, Box, Stack, ScrollView, Text, and Loader each participate in the release graph.
- Audit note: The patch is an ownership graph, not one helper.

**Inheritance / structural**
- Loader extends Text; the X019 Text.dispose shim was retired (PR2) and Loader.dispose owns the timer cleanup directly.
- ScrollView and Stack override container lifecycle methods.
- Audit note: Override and super edges were checked before any retirement classification.

**Host**
- src/tui-app.ts OverlayBroker.disposeAll and overlay leases
- editor seat, panels, timers, and fullscreen surface teardown
- test/extension/pi-component-compat.vitest.ts public component compatibility
- src/tui/pickers/model-picker.ts ModelPicker ownership-safe external dispose (idempotent disposed latch; teardown never closes/applies/navigates, and a late write settlement cannot act on a dead surface)
- Audit note: Host final teardown relies on exactly-once release. The /model ModelPicker implements ownership-safe external dispose so a late async settle cannot repaint or apply after teardown (regressions in test/tui/model-picker.vitest.ts).

**Public / extension**
- Stable/Advanced/Unstable extension mounts and public component leases
- component compatibility surface accepts optional dispose
- Audit note: Extension-owned remountable leases intentionally opt out of overlay disposeOnHide.

**Behavioral coupling**
- removed children are detached before disposal
- repeated dispose is a no-op
- disposeOnHide is opt-in so remountable overlays survive hide
- Stack clears its second layout representation
- Audit note: Type-compatible removal can leak timers or resurrect disposed children.

#### Guarding tests

- test/extension/pi-component-compat.vitest.ts: close idempotency, exactly-once disposal, lease invalidation, fullscreen migration
- packages/pi-tui/test/dispose-lifecycle.test.ts: Container and ScrollView ownership
- packages/pi-tui/test/layout.test.ts: Stack entries and disposed layout behavior
- packages/pi-tui/test/overlay-options.test.ts: disposeOnHide ownership
- packages/pi-tui/test/dispose-lifecycle.test.ts: MouseRegion dispose forwarding — owned child disposed exactly once, wrapped Loader timer cleared
- test/tui/model-picker.vitest.ts: ModelPicker ownership-safe external dispose — dispose latches without close/apply/navigation, and a late write settlement after teardown makes no close/open decision
- test/extension/advanced-interactive.vitest.ts: an approval-preserving fullscreen swap re-projects the SAME approval seat frame; settling releases/disposes the sheet once and leaves no frame behind
- test/runner-viewer-task-integration.test.ts: switching sessions tears down the Job status viewer with its Task Browser (the tracked child closer)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui.ts
- packages/tui/src/components/scroll-view.ts
- packages/tui/src/components/text.ts
- packages/tui/src/components/loader.ts
- packages/tui/src/components/box.ts
- packages/tui/src/components/settings-list.ts
- packages/tui/src/components/stack.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The pinned baseline has no fork-wide optional dispose ownership graph. The audited upstream reference has isolated disposable components, but not the host's Container/Stack/overlay exactly-once contract.

#### Retirement conditions

- Do not retire in a ledger cleanup. A dedicated lifecycle architecture change must replace every ownership edge and preserve exactly-once teardown, remount behavior, extension lifetime, and final OverlayBroker cleanup.
- Run the full component compatibility, layout, overlay, timer, and extension lifecycle suites.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Known ownership graph was re-read in the audited checkout. X007 remains KEEP HARD; no source deletion or upstream absorption experiment was attempted. Re-audited after the v0.85.1 mouse-parity pass: the Model/Effort async submenu ownership chain is closed by external disposal. Re-verified for the v1.1.0 re-vendor (abe508e1): the Box/Container/SettingsList disposal seams are untouched upstream and the transplant kept every dispose exactly-once guard. PR 1: SettingsList submenu disposal coverage was retired when src/components/settings-list.ts was restored byte-identical to the pinned upstream component; Container/Box/Stack/ScrollView/Loader/MouseRegion/overlay disposal remains active and tested.

### X008 — Serialized terminal color queries with a late-reply tombstone (retired)

- Status: `SUPERSEDED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/tui.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The fork serialized the upstream full color query so a late reply could never be attributed to a later query, and ended each burst with its own sentinel. Both halves are retired: the external review of PR #272 showed the DA1 sentinel shared ProcessTerminal's keyboard-negotiation accounting (X016) and a later DSR 6/CPR sentinel collided with the legacy modified-F3 key encoding. The host never needed the full transaction (it reads only the background), so the serialization, tombstone, sentinels and the DA-debt window were deleted and the whole full-query region of packages/pi-tui/src/tui.ts restored to upstream verbatim; the host uses the narrow OSC 11 observation instead (X060).

#### Changed surface

- retired: queryTerminalColors wrote at most one outstanding burst (terminalColorQueryWritten / pumpTerminalColorQueries)
- retired: a timed-out head query stayed the outstanding tombstone until its sentinel arrived, and a query that timed out behind it was dropped as never written
- retired: the burst ended with a fork sentinel (a DA1 request, then a DSR 6 request) instead of upstream's DA1, with DEVICE_ATTRIBUTES_DEBT_TIMEOUT_MS bounding the keyboard-negotiation debt
- retired: an unowned OSC color reply, a cursor-position report and a DA1 were swallowed at the TUI layer

#### Dependency map

**Vendor internal**
- No vendor code calls the retired serialization helpers: pumpTerminalColorQueries/terminalColorQueryWritten were private to TuiBase and were deleted with it.
- ProcessTerminal keeps upstream's DA1 consumption and stop/restart semantics (X016); the DA-debt deadline that only existed for X008 was deleted with it.
- Audit note: The retirement removed private helpers only; no vendor-internal consumer remained.

**Inheritance / structural**
- None found (audited).
- Audit note: The serialization introduced no inheritance edge; TuiMainScreen and TuiAltScreen inherit queryTerminalColors from TuiBase either way.

**Host**
- TuiApp no longer calls queryTerminalColors at all: runAutoDetect uses queryTerminalBackgroundColor (X060), and trackTerminalTheme only toggles Mode 2031.
- Audit note: The host was the only local consumer of the serialized full query; its theme path now uses the narrow seam.

**Public / extension**
- queryTerminalColors stays public and upstream-verbatim (OSC 10/11/4 + DA1, FIFO attribution, onLateReply); a consumer that needs the foreground or the palette still uses it, now with upstream's semantics instead of the fork's serialized ones.
- Audit note: The retirement removes a fork-specific guarantee from a public method, not the method or its return shape.

**Behavioral coupling**
- input hygiene for OSC 11 replies is now owned by the narrow seam on screens that use it (X060); other color replies follow upstream again
- the keyboard-negotiation DA accounting is back to upstream's unbounded count pairing (X016)
- Audit note: Both behavioral changes are deliberate and are pinned by the X060 tests plus the upstream suite.

#### Guarding tests

- retired: packages/pi-tui/test/terminal-colors.test.ts now runs the upstream v1.1.0 suite verbatim against the restored implementation (no DSR/CPR sentinel, no write serialization)
- retired: the retired serialization/sentinel tests (osc11-query.test.ts and the DA1 cross-layer describe in terminal.test.ts) were deleted rather than left asserting a mechanism that no longer exists
- replacement coverage: the host-visible behavior the retirement kept lives in packages/pi-tui/test/terminal-background-query.test.ts (X060) and test/app/settings-theme-boot.vitest.ts (X060)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui.ts
- packages/tui/src/terminal.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The full-query region of packages/pi-tui/src/tui.ts is upstream v1.1.0 verbatim: one OSC 10 + OSC 11 + OSC 4 x16 burst ending in a DA1 request, FIFO attribution to the oldest pending query, and late replies delivered to onLateReply. Only the narrow background observation (X060) is local, and it never writes the full transaction.

#### Retirement conditions

- Delete the serialization/sentinel machinery rather than re-tuning it, restoring the upstream tui.ts full-query region and the upstream terminal.ts DA consumption verbatim.
- Move the host's theme detection onto a narrow OSC 11 observation, so the retired transaction has no local consumer.
- Keep the upstream full-query tests verbatim and replace the retired-scenario tests with the narrow seam's own tests before changing the status.

#### Replacement mapping

- full-query write serialization + fork sentinel -> retired; upstream queryTerminalColors is used verbatim (test: packages/pi-tui/test/terminal-colors.test.ts)
- host theme detection over the full transaction -> X060 narrow OSC 11 background observation (test: packages/pi-tui/test/terminal-background-query.test.ts and test/app/settings-theme-boot.vitest.ts)
- keyboard-negotiation DA debt window -> upstream X016 count pairing, unbounded (test: packages/pi-tui/test/terminal.test.ts)

#### Retirement evidence

- packages/pi-tui/src/tui.ts full-query region and terminal.ts negotiation handler diff clean against the pinned upstream abe508e1 snapshot
- fork suite green on the new source (upstream color-query suite included, retired-transaction tests deleted)
- root bundle typecheck + product suite green with the host on the narrow seam
- pi-vendor-diff --strict, pi-divergence-ledger and pi-surface-compat gates green on the new source

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Retired in PR #272 after the external review: the CPR/F3 blocker is closed by deleting the CPR consumption logic, and the DA1 cross-layer blocker by the host no longer issuing a full query. The record is kept as history; it must not be read as a claim that upstream's full query was fixed.

### X009 — No stray spacer blank on the final row when exiting

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/tui-main-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Exit cleanup must not write a spacer when the cursor is already on the terminal's final row, otherwise a blank remains visible after the TUI stops.

#### Changed surface

- beforeTerminalStop conditional final-row spacer write

#### Dependency map

**Vendor internal**
- TuiMainScreen exit cursor position and terminal stop writer share the final-row calculation.
- Audit note: The behavior sits in the render/exit boundary.

**Inheritance / structural**
- TuiMainScreen extends the main screen implementation used by the host.
- Audit note: No override consumer of the spacer branch was found.

**Host**
- TuiApp normal exit and terminal restart paths.
- Audit note: The host relies on clean terminal restoration.

**Public / extension**
- None found (audited).
- Audit note: Exit cleanup is not extension-controlled.

**Behavioral coupling**
- final-row exit leaves no painted spacer
- non-final-row cursor cleanup remains intact
- Audit note: The visible terminal state is the contract.

#### Guarding tests

- packages/pi-tui/test/tui-render.test.ts: direct final-row stop cleanup fixture
- Missing integration test through the full terminal exit path; retain the focused fixture until that coverage exists

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-main-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream writes the spacer unconditionally; the local branch avoids a visible final-row artifact.

#### Retirement conditions

- Add a dedicated final-row exit regression and retire only if upstream adopts the same conditional write.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Kept active. The audit found no direct extension consumer but the host-visible exit terminal state is a behavioral contract.

### X010 — Capped ESC-prefix scans

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/stdin-buffer.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

An unbounded or corrupt ESC prefix must not trigger repeated large reslices. The 1024-byte cap degrades an unterminated prefix to ordinary input with bounded work.

#### Changed surface

- MAX_ESCAPE_SEQUENCE_LENGTH scan cap
- oversized ESC-prefix fallback

#### Dependency map

**Vendor internal**
- StdinBuffer scan cursor, prefix parser, and fallback consume the same buffered input.
- Audit note: The cap protects the parser's complexity boundary.

**Inheritance / structural**
- None found (audited).
- Audit note: No subclass or structural consumer found.

**Host**
- ProcessTerminal stdin path and host input router consume decoded chunks.
- Audit note: The host cannot bound a prefix after the buffer has accepted it.

**Public / extension**
- None found (audited).
- Audit note: Raw stdin buffering is below the extension API.

**Behavioral coupling**
- the 1024-byte cap bounds an incomplete ESC prefix
- valid CSI and modifier sequences remain decodable
- the existing long-prefix fixture is only 100 characters and does not reach the cap
- Audit note: This is a robustness boundary; the direct regression feeds an 1100-character incomplete prefix and verifies the buffer degrades and drains it.

#### Guarding tests

- packages/pi-tui/test/stdin-buffer.test.ts: valid ESC sequence, long-prefix, and >1024-byte incomplete-prefix degradation cases

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/stdin-buffer.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Both the pinned baseline and the audited upstream reference buffer do not contain the local hard cap for an unterminated ESC prefix.

#### Retirement conditions

- Retire only after upstream provides an equivalent bounded parser and valid-sequence compatibility tests cover oversized and corrupt input.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: The audit treats input complexity as a runtime safety property, not an import-consumer question.

### X011 — Input prompt clips on extremely narrow widths

- Status: `ABSORBED_UPSTREAM`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/components/input.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Input must render a clipped prompt at tiny widths instead of emitting an overwide raw line that corrupts the terminal layout.

#### Changed surface

- prompt clipping before render padding and cursor placement

#### Dependency map

**Vendor internal**
- Input prompt width, value rendering, and cursor geometry share the available width.
- Audit note: The guard runs at the component boundary.

**Inheritance / structural**
- SettingsList owns Input instances and forwards focus (X042); the Host SearchablePicker owns its search Input.
- Audit note: Wrapper components inherit the narrow-width behavior through their child.

**Host**
- Question free-text, search boxes, picker filters, and task/history inputs.
- Audit note: Multiple host surfaces can be mounted in narrow terminals.

**Public / extension**
- Public Input component render behavior.
- Audit note: No private host implementation replaces Input rendering.

**Behavioral coupling**
- zero and one-column grants never emit negative or overwide padding
- prompt remains visible enough for editing
- Audit note: Narrow rendering is a visible contract even without a unique host symbol.

#### Guarding tests

- packages/pi-tui/test/input.test.ts: direct tiny-width prompt clipping regressions (width 0 and width 1)
- narrow-width editor, settings, and component render suites exercise the behavior through wrappers

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/input.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The pinned v1.1.0 baseline (abe508e1) already clips the prompt at tiny widths (availableWidth <= 0 returns truncateToWidth(this.prompt, width, "")); the local source matches the upstream baseline exactly for this behavior.

#### Retirement conditions

- Keep the upstream prompt-clipping behavior and do not resurrect the raw-prompt fallback.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- git blob comparison at the pinned commit shows no local source divergence for the prompt-clipping path.
- The pinned v1.1.0 upstream input.ts returns truncateToWidth(this.prompt, width, "") when availableWidth <= 0.
- Gate evidence: fork typecheck, fork tests, generated-ledger validation, and strict source-diff coverage pass with the record absorbed.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Absorbed upstream: the pinned v1.1.0 baseline (abe508e1) already clips Input prompts at extremely narrow widths, so the fork keeps the pinned upstream behavior with no local source divergence; direct width-0/1 regressions guard the absorbed behavior (equivalence YES; re-confirmed at v1.1.0).

### X012 — Deterministic fuzzy tie sort

- Status: `SUPERSEDED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `LOW`
- Files: `src/fuzzy.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The local comparator explicitly preserved input order for equal fuzzy scores. Supported Node engines guarantee stable Array.prototype.sort, so the explicit tie term was redundant and has been removed (PR2).

#### Changed surface

- fuzzyFilter result index tie-breaker

#### Dependency map

**Vendor internal**
- fuzzyFilter constructs result order and passes it directly to sort.
- Audit note: No secondary randomization or map is involved.

**Inheritance / structural**
- None found (audited).
- Audit note: The helper has no inheritance or structural implementation edge.

**Host**
- Host transcript, picker, and command search paths use fuzzyFilter results.
- Audit note: Ordering is user-visible in search results.

**Public / extension**
- Fuzzy helper is used by fork-exported providers and picker behavior.
- Audit note: The result array order is observable.

**Behavioral coupling**
- equal scores preserve original input order
- supported engine range is Node >=22.19 or >=24
- Audit note: The candidate depends on the ECMAScript stable-sort guarantee, not merely on a matching function name.

#### Guarding tests

- packages/pi-tui/test/fuzzy.test.ts: equal-score ordering and fuzzy result behavior

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/fuzzy.ts
- packages/tui/package.json
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: With the package's supported Node engine, upstream score-only sort is stable and preserves the same input-order ties. The explicit index comparator was therefore runtime-equivalent and has been removed. Semantic equivalence relies on the supported runtime stable-sort guarantee; this is not evidence of a new upstream implementation.

#### Retirement conditions

- Confirm the project engine floor, comparator input order, and equal-score regression on every supported Node boundary.
- Run the deletion experiment: restore upstream fuzzy.ts, run vendor fuzzy tests, bundle tests, typecheck, and both vendor gates; keep the explicit comparator if any result changes.

#### Replacement mapping

- fuzzyFilter explicit index tie-break -> supported Node/ECMAScript stable-sort state -> packages/pi-tui/test/fuzzy.test.ts equal-score ordering test

#### Retirement evidence

- supported engine range is Node >=22.19 / >=24 (root and pi-tui package engines)
- fuzzy.ts restored byte-identical to pinned upstream b79e4cc (blob 73c10dcf4b134bfefba2978281b2a6f94352c5b8)
- existing equal-score regression remains green after deletion (packages/pi-tui/test/fuzzy.test.ts)
- fork typecheck/test/build, surface compat, divergence ledger, strict vendor diff, root build/typecheck/test:bundle green

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Retired in PR2: the explicit index tie-break was removed and fuzzy.ts restored byte-identical to the pinned upstream. Equal-score input order is preserved by the supported ECMAScript stable-sort guarantee and remains guarded by the equal-score regression; this is not evidence of a new upstream implementation.

### X013 — setIndicator never revives a stopped loader

- Status: `REMOVED_UNUSED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/components/loader.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The former patch changed setIndicator after stop, but the host uses its own WorkingIndicator and no vendor Loader path consumes that behavior.

#### Changed surface

- Former setIndicator stopped-loader branch; no local patch remains

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: No vendor component constructs or calls Loader/setIndicator in the audited source.

**Inheritance / structural**
- None found (audited).
- Audit note: No override or super consumer of the removed branch was found.

**Host**
- None found (audited).
- Audit note: Host busy feedback is WorkingIndicator in src/, not Loader.

**Public / extension**
- None found (audited).
- Audit note: Loader remains root-exported, but no known in-repo extension or public contract requires the removed stopped-loader setIndicator behavior; external consumers cannot be enumerated from this checkout.

**Behavioral coupling**
- None found (audited).
- Audit note: The old semantic change has no supported consumer; upstream restart behavior is retained.

#### Guarding tests

- No dedicated setIndicator regression exists; loader lifecycle/timer ownership was audited separately and no focused package test guards the removed behavior

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/loader.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The upstream setIndicator behavior is retained and no vendor or host consumer requires the former stopped-loader behavior.

#### Retirement conditions

- Keep the upstream loader implementation and recheck Loader construction/searches whenever the host adds a loader consumer.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Deletion evidence: current audited host search found WorkingIndicator as the busy indicator and no Loader/setIndicator call path.
- Pinned source and local source match for the retired branch; strict vendor diff reports no stale active entry for this record.
- Gate evidence: fork typecheck, fork tests, generated-ledger validation, and strict source-diff coverage pass with the record retired.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Historical removal rechecked with vendor-internal and host searches. The previous host busy-indicator claim remains rejected.

### X014 — Measured line widths cached

- Status: `REMOVED_UNUSED`
- Category: `PERF_HOST_DEPENDENT`
- Risk: `MEDIUM`
- Files: `src/layout.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Repeated measureWidth calls should reuse the maximum visible line width for a component and width within a frame instead of rescanning styled lines at every call site.

#### Changed surface

- layout context maxWidthCache keyed by component and width
- measureWidth cache lookup and population

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: Audited layout call sites: maxWidthCache was only initialized in renderLayoutFrame and read/written by measureWidth; no vendor-internal consumer remains.

**Inheritance / structural**
- None found (audited).
- Audit note: No subclass or layout node overrides or exposes the cache; LayoutContext stays private to layout.ts.

**Host**
- None found (audited).
- Audit note: Audited Host src/** and tests: zero references to maxWidthCache; layout measurement is reached only through package-internal measureWidth.

**Public / extension**
- None found (audited).
- Audit note: No public or extension API exposes LayoutContext or maxWidthCache.

**Behavioral coupling**
- None found (audited).
- Audit note: The cache was unobservable except through frame cost; the 2026-10-11 A/B benchmark measured 0 cache-serviceable calls per frame with noisy 0.92x-1.05x medians, and measureWidth now matches pinned upstream.

#### Guarding tests

- packages/pi-tui/test/layout.test.ts: measure and scrollbar layout correctness on the restored upstream measureWidth
- scripts/bench/div-cache-ab.mts: X039 and X035 workloads remain runnable without the removed X014 family

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/layout.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream remeasures visible lines on every measureWidth call; its scrollbar clamp is already baseline and is not part of this divergence.

#### Retirement conditions

- Product decision: no per-frame maxWidthCache; measureWidth keeps the pinned upstream single-pass renderCached reduce.
- Recheck only if a future measured workload demonstrates a cache-serviceable repeated width measurement that justifies a new divergence.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Deletion evidence: LayoutContext.maxWidthCache, its per-frame initialization, and the measureWidth cache lookup/population were removed from packages/pi-tui/src/layout.ts; measureWidth is restored to the pinned upstream single-line implementation.
- Benchmark evidence: the 2026-10-11 A/B benchmark recorded 0 cache-serviceable measureWidth calls per frame across auto-stack, aliased, churn, and host-tree shapes with paired medians 0.92x-1.05x noise; scripts/bench/div-cache-ab.mts has no X014 workload or reference left.
- Gate evidence: fork typecheck, full fork tests, fork build, targeted Host tests, gate:pi-surface-compat, gate:pi-divergence-ledger, gate:pi-vendor-diff --strict, root build/typecheck/test:bundle and mise run check pass after deletion.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: PR 1 pre-revendor retirement audit: maxWidthCache was deleted after the 2026-10-11 benchmark showed 0 cache-serviceable calls per frame; all dependency classes were re-audited empty and measureWidth matches the pinned upstream baseline.

### X015 — Dead _lastEventType state

- Status: `ABSORBED_UPSTREAM`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `LOW`
- Files: `src/keys.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The former local cleanup targeted _lastEventType. The field is still written by Kitty parsing in the upstream baseline, but the current isKeyRelease implementation checks the raw input directly; the source representation is retained because the former local removal is no longer a local diff.

#### Changed surface

- Former _lastEventType removal; no local patch remains

#### Dependency map

**Vendor internal**
- Kitty parser writes _lastEventType; the current isKeyRelease helper does not read it directly.
- Audit note: The write is retained in the pinned baseline, while the old ledger claim that isKeyRelease consumes it was not confirmed.

**Inheritance / structural**
- None found (audited).
- Audit note: No subclass edge beyond the key parser implementation.

**Host**
- Host keybinding and modifier decoding consume key release state indirectly.
- Audit note: The removed cleanup is not a host-owned replacement.

**Public / extension**
- None found (audited).
- Audit note: No extension directly accesses the private field.

**Behavioral coupling**
- key-release behavior remains unchanged
- the retained parser write is dead for isKeyRelease, which scans raw input
- Audit note: The old cleanup is absorbed because the pinned baseline/reference source representation is identical; it is not evidence that isKeyRelease consumes _lastEventType.

#### Guarding tests

- packages/pi-tui/test/keys.test.ts: key release and printable decoding behavior

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/keys.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Both the pinned baseline and the audited upstream reference retain the field and its parser writes, but isKeyRelease currently uses raw-sequence checks rather than reading _lastEventType; the local source matches the upstream baseline.

#### Retirement conditions

- Keep the upstream key parser state and do not resurrect the former dead-field cleanup.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- git blob comparison at the pinned commit shows no local source divergence for X015.
- The audited upstream reference source retains the parser write; local isKeyRelease source was checked and does not read _lastEventType directly.
- Gate evidence: fork typecheck, fork tests, generated-ledger validation, and strict source-diff coverage pass with the record absorbed.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Historical absorbed record rechecked; its old title is retained for provenance, not as an instruction to edit keys.ts.

### X016 — start does not stack terminal listeners

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `CRITICAL`
- Files: `src/terminal.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Restarting ProcessTerminal during fullscreen transitions must replace every owned listener and buffer exactly once, preserve the original raw mode, and keep Kitty keyboard negotiation balanced. The synchronous process-exit recovery also clears an active OSC 7501 status only when support was confirmed, so an abnormal exit cannot leave the terminal's previous working/blocked state stale.

#### Changed surface

- remove-before-assign resize and stdin data listeners
- destroy previous StdinBuffer and clear negotiation state
- capture raw state only on first start
- push Kitty protocol once per start/stop cycle
- synchronous process-exit recovery clears supported, active OSC 7501 status exactly once; unsupported or inactive status is left untouched

#### Dependency map

**Vendor internal**
- ProcessTerminal start/stop, StdinBuffer callback, resize listener, raw mode, and Kitty push/pop state form one lifecycle.
- ProcessTerminal.restoreOnExit appends OSC 7501 state=clear only when support is confirmed and programStatus is active; normal stop removes the TuiBase exit handler, preventing a second clear.
- Audit note: Fixing only resize leaves duplicate stdin delivery or raw-mode leaks.

**Inheritance / structural**
- ProcessTerminal implements the Terminal interface consumed by TuiBase and screens.
- Audit note: No alternate implementation can repair a duplicated ProcessTerminal listener.

**Host**
- TuiApp fullscreen toggle restarts the terminal and reuses the input handler.
- Audit note: A repeated start is a real host path.

**Public / extension**
- Extension surfaces observe terminal input through the canonical host router.
- Audit note: The raw terminal lifecycle itself is not exposed to Stable plugins.

**Behavioral coupling**
- one stdin chunk reaches the handler once
- stop restores the original cooked/raw state
- Kitty push/pop remains balanced
- resize ownership does not accumulate
- process exit without stop writes one state=clear after a supported active status
- process exit writes no status clear when support is absent or no status is active
- normal stop clears active status once and unregisters the process-exit hook
- Audit note: The type shape remains unchanged while runtime delivery duplicates.

#### Guarding tests

- packages/pi-tui/test/terminal.test.ts: repeated resize listener, stdin listener, raw state, and Kitty protocol tests
- test/tui/process-tui-slot.vitest.ts and fullscreen restart coverage
- packages/pi-tui/packages/pi-tui/test/exit-restore.test.ts: active supported Program Status clears once on direct process exit; unsupported and inactive negative controls; normal stop clears once without process-exit duplication

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/terminal.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream stacks listeners and re-captures state on repeated start; it does not provide the local all-resource swap and negotiation balance. U1's restoreOnExit() also omits OSC 7501 state clearing, unlike stop(); the fork clears it only when supported and active.

#### Retirement conditions

- Retire only after upstream exposes equivalent repeated-start ownership across resize, stdin, buffers, raw state, timers, and Kitty protocol negotiation.
- Run the complete repeated-start/stop and fullscreen restart tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Rechecked the ProcessTerminal lifecycle at PR #584 follow-up: repeated-start ownership remains unchanged, and direct process.exit() now clears OSC 7501 only when supported and active. Guarded by packages/pi-tui/test/exit-restore.test.ts positive/negative cases; normal stop remains exactly once.

### X017 — Regular mode owns no mouse

- Status: `ABSORBED_UPSTREAM`
- Category: `LOCAL_UX`
- Risk: `LOW`
- Files: `src/tui-main-screen.ts`, `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Mouse handling belongs to the alternate fullscreen screen; regular mode remains mouse-free in the pinned upstream baseline.

#### Changed surface

- Former regular-screen mouse ownership change; no local patch remains

#### Dependency map

**Vendor internal**
- Main and alternate screen constructors keep separate mouse/input ownership.
- Audit note: The source comparison shows the local split matches upstream.

**Inheritance / structural**
- TuiMainScreen and TuiAltScreen share TuiBase but install different screen input behavior.
- Audit note: The distinction is structural screen ownership.

**Host**
- Host fullscreen interactions are installed on TuiAltScreen; regular transcript uses app routing.
- Audit note: No host replacement is needed for the absorbed difference.

**Public / extension**
- None found (audited).
- Audit note: Screen mouse ownership is below the stable extension surface.

**Behavioral coupling**
- regular mode does not claim mouse chunks
- fullscreen mode retains mouse selection/click handling
- Audit note: The ownership split remains observable.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: alternate-screen mouse behavior
- bundle fullscreen input tests

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-main-screen.ts
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Both the pinned baseline and the audited upstream reference assign mouse behavior to the alternate screen and leave regular mode mouse-free; local source matches.

#### Retirement conditions

- Keep the upstream screen ownership split and recheck it on every re-vendor.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Pinned source blob comparison found no local patch for X017.
- Current source and fullscreen tests preserve alternate-only mouse ownership.
- Gate evidence: fork typecheck, fork tests, generated-ledger validation, and strict source-diff coverage pass with the record absorbed.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Historical absorbed record retained to prevent the old divergence from silently returning to the active manifest.

### X018 — Click granularity guard, onCellClick, and stale mouse-target revalidation

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/tui-alt-screen.ts`, `src/tui.ts`, `src/components/box.ts`, `src/components/mouse-region.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host needs single-cell fullscreen clicks for click-to-expand. Double-click selection must remain native word selection, and single-click handling must not duplicate clipboard feedback. Pointer events must also never reach a stale target: an overlay hidden or removed since the last paint, a layout root replaced via setLayoutRoot, or a component removed from a Container mid-gesture must stop receiving press/drag/release events immediately (the cached layout frame only refreshes on the next paint). Host-owned interactive disclosure targets may consume the first plain single click through onCellClick; double-click word selection remains the selection behavior on rows that stay selection-owned. PR #197 deliberately changes the ownership of long-user bubble text rows: the bubble itself, in both collapsed and expanded states, is now a Host disclosure target — ordinary rows that display canonical user text and were previously selection-owned. Those specific user-text rows therefore no longer promise double-click word selection: the first complete plain click runs the local expand/collapse action. This is a Host ownership decision (which painted rows are click-owned controls versus selection-owned text), not a change to the fork's click-granularity classifier.

#### Changed surface

- onCellClick callback for character-granularity clicks, plus the onCellPress press-half callback (the host records a press-time semantic identity so the release click can reject targets that repainted onto the same cell)
- single/double click branch ownership
- overlay mouse dispatch skips entries no longer mounted or visible
- gesture capture/press targets are revalidated against the live component tree (overlay roots AND their subtrees, layout root, direct children) and cleared when stale
- Container/Box mouse-layout caches are validated against live children (length + identity) before reuse and never re-render un-painted children (no ghost clicks)
- the selection fallback’s synthesized click is restricted to the press-time hit relationship (a control painted after a structural repaint between press and release cannot receive it)
- the mouse-dispatch recorder/allow-set are per-event isolated with depth-based save/restore for BOTH SGR mouse and wheel events: no dead-instance retention, nested raw dispatches (including wheels) are not filtered by an outer allow-set, and nested selection gestures cannot overwrite the outer press snapshot; a full nested press+release pair is documented as unsupported and its click is safely dropped
- wrapper gesture targets (MouseRegion, Host Frame) are rewritten to the mounted wrapper, with focus requests landing on the wrapper too
- MouseRegion transparently forwards handleInput/wantsKeyRelease and the Focusable focused flag to its child
- setLayoutRoot clears an in-flight component mouse gesture
- the selection press-time dispatch snapshot is released when the selection gesture ends (no dead component references retained between gestures)
- a stationary first press on a HIDDEN auto scrollbar jumps the track / starts a drag immediately (includeHiddenAuto on the press path, matching the hover path)
- when a mounted overlay is hit, in-flight pointer gestures that started outside are cancelled (selection gesture + snapshot, scrollbar drag) — the hidden selection must not reappear after the overlay closes and the drag must not resume on release
- the retained mouse-press target's click synthesis is painted-placement fenced: a still-mounted component whose overlay moved or reflowed (e.g. a centered overlay that grew after the press selected a described row) does not receive a synthetic click retargeted with the old origin
- the painted-placement liveness check re-derives a nested descendant's CURRENT painted origin from the last-painted child layouts (Box padding + preceding sibling heights): a descendant that reflowed INSIDE a stable overlay root (a preceding sibling grew) no longer receives a synthetic click retargeted with the old origin
- a delegated (forwarded) mouse result re-targets the gesture owner: the forwarding component becomes the retained press target with its own origin recomputed, so a delegating component that is not a Container (e.g. a SettingsList that renders its submenu itself) can be located by the painted-placement liveness check and re-routes the release click through its own current hit-testing
- upstream's resetTextSelection() is adopted AND wired: the Host drops the vendor text selection (and its multi-click history) when a transcript WINDOW replacement puts different content under the selection coordinates; ordinary re-renders, disclosure toggles, theme changes and streaming appends keep the user selection (upstream #9311, whose coding-agent calls it before rendering a replaced transcript)

#### Dependency map

**Vendor internal**
- Alt-screen mouse selection state, click granularity, and clipboard callback share the selection lifecycle.
- Audit note: The callback cannot be extracted without preserving native selection behavior.

**Inheritance / structural**
- TuiAltScreen extends TuiBase and owns the fullscreen viewport listener.
- Audit note: No subclass replaces click classification.

**Host**
- src/tui-app.ts handleFullscreenClick expands the question/transcript surface, and resolves the long-user disclosure bubble (issue #192 / PR #197) as a whole-bubble local disclosure surface in both states — its text rows are click-owned, so the first plain single click on them runs the Host expand/collapse action instead of selection.
- test/extension/long-user-disclosure.vitest.ts pins the ownership change: the first complete click on a long-user bubble (collapsed or expanded) acts immediately, so no deferred double-click window exists on that surface.
- Audit note: The callback is a direct host seam. The long-user bubble is intentionally different from ordinary selection-owned transcript text: its text rows themselves are now Host disclosure targets, so their first plain click is consumed by local expand/collapse. Recorded here so a revendor audit separates the two contracts: the fork owns single/double/drag gesture classification; the Host owns which painted rows are click-owned controls and which stay selection-owned text.

**Public / extension**
- TuiAltScreen options expose the click callback through the public component constructor.
- Audit note: The shape is also consumed by compatibility tests.

**Behavioral coupling**
- single click invokes host callback
- double click selects a word and preserves copy-on-select semantics
- selection feedback is not duplicated
- a hidden/removed overlay or a replaced/removed layout target never receives pointer events, even before the next paint
- a layout-root retained target's click synthesis is current-origin fenced: a descendant that reflowed inside its ancestor (sibling heights changed) does not receive a synthetic click retargeted with the old origin — containment of the old point is not enough
- Audit note: A callback with the wrong granularity is not equivalent. Liveness is checked against the currently mounted component tree, never the cached layout frame, so structural changes take effect immediately.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: onCellClick and double-click selection
- test/domain/transcript-rendering.vitest.ts and test/app/thinking-disclosure.vitest.ts: fullscreen click-to-expand host behavior; test/client/transcript-tool-cards.vitest.ts: mounted transcript gesture currentness
- packages/pi-tui/test/mouse-components.test.ts: stale overlay mouse targets — hidden overlay clicks and captured drags after hide()
- packages/pi-tui/test/mouse-components.test.ts: stale layout mouse targets — captured drags after setLayoutRoot swap and after removing a layout node mid-gesture
- packages/pi-tui/test/mouse-components.test.ts: stale fresh-press dispatch — removed components and replaced seat children receive no new presses, and not-yet-painted replacements receive no ghost clicks
- packages/pi-tui/test/mouse-components.test.ts: selection fallback click across a repaint — a click whose press was rejected before a repaint does not transfer to the newly painted child
- packages/pi-tui/test/mouse-components.test.ts: mouse dispatch recorder lifecycle — the module recorder is cleared after each event (no dead-instance retention)
- packages/pi-tui/test/mouse-components.test.ts: nested mouse dispatch isolation — a nested press or wheel triggered during a synthetic click is not filtered by the outer allow-set, and a nested selection gesture cannot overwrite the outer press snapshot
- packages/pi-tui/test/mouse-components.test.ts: wheel event isolation — a top-level wheel leaves no residual components in the reached set, and a nested wheel is not filtered by the outer allow-set
- packages/pi-tui/test/mouse-components.test.ts: nested gesture targets — SelectList inside an overlay-root Container and inside a MouseRegion still fire onSelect
- packages/pi-tui/test/mouse-components.test.ts: MouseRegion transparent keyboard forwarding, wrapper focus ownership, and Focusable flag propagation (CURSOR_MARKER)
- test/app/busy-enter.vitest.ts: fullscreen /settings SettingsList row responds to a mouse click through the Host Frame wrapper; frame borders/padding do not activate rows
- test/extension/editor-seat-non-owning.vitest.ts: ghost click and selection-fallback cross-repaint regressions on the production EditorSeatMount path
- packages/pi-tui/test/tui-alt-screen.test.ts: selection press-time component snapshot lifecycle — the press snapshots the reached set and the release clears it
- packages/pi-tui/test/tui-alt-screen.test.ts: hidden auto scrollbar track jumps on a stationary first press; in-flight selection gesture and scrollbar drag are cancelled when the pointer lands on a capturing overlay
- test/tui/question-flow.vitest.ts: a QuestionFlow option press followed by keyboard navigation and repaint cannot activate a different option on release
- test/tui/question-flow.vitest.ts: an inert press that repaints into the scroll-marker row must not toggle the expanded panel (the marker is a distinct semantic target via the MARKER_ROW sentinel)
- packages/pi-tui/test/tui-alt-screen.test.ts: a centered SettingsList overlay that grows and moves after the press does not receive a ghost synthetic click at the original cell; a fresh press at the new row works
- packages/pi-tui/test/tui-alt-screen.test.ts: a child nested inside a padded Box overlay root still receives the synthetic click (the painted-placement check compares the ROOT placement snapshot, not the child's padding-offset origin)
- packages/pi-tui/test/tui-alt-screen.test.ts: a descendant that reflowed inside a stable overlay root (sibling heights changed, root bounds identical) does not receive a ghost synthetic click at the original cell; a fresh press at the new row works
- packages/pi-tui/test/tui-alt-screen.test.ts: a layout-root descendant that reflowed inside its ancestor (header shrank, target moved) does not receive a ghost synthetic click at the original cell — the click fence compares the target's CURRENT painted origin (ancestor rect + last-painted child offset), not old-origin containment; a fresh press at the new row works
- packages/pi-tui/test/tui-alt-screen.test.ts: an implicit-document child (legacy single-document mode, no setLayoutRoot) that reflowed after a sibling shrank does not receive a ghost synthetic click at the original cell — the click fence compares the target's CURRENT painted origin (implicit document box origin + TuiBase last-painted child offset), not mounted liveness; a fresh press at the new row works
- packages/pi-tui/test/mouse-components.test.ts: keeps a settings list focused when a click in its submenu closes the submenu (the delegated press target is the forwarding component and re-routes the release click)
- packages/pi-tui/test/tui-alt-screen.test.ts: resetTextSelection drops an active selection and the multi-click history a real click recorded
- test/tui/compact-window-hardening.vitest.ts: a window replacement resets the fullscreen selection while a same-window rebuild and an expand rebuild keep it (mutation-checked)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has no onCellClick callback and therefore cannot express host fullscreen click ownership.

#### Retirement conditions

- Retire only when upstream supplies a callback with the same single-cell/double-click and clipboard ordering semantics, AND revalidates gesture targets against the live component tree (hidden/removed overlays, replaced layout roots, removed layout nodes must stop receiving pointer events before the next paint), AND a stale mouse-layout cache dispatches neither removed children nor not-yet-painted replacements until the next real render (no ghost clicks), AND the selection fallback’s synthesized click cannot transfer to a control painted after the press, AND mouse dispatch isolation covers wheel events as well as SGR mouse events (a top-level wheel leaves no residual components in the reached set, and a nested wheel is not filtered by an outer allow-set), then run fullscreen, selection, stale-target, ghost-click, cross-repaint, and wheel-isolation compatibility tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the host callback is a structural and behavioral seam, not a convenience import. 2026-09-29: host dependency re-verified after PR #197 declared the long-user bubble's ordinary user-text rows (collapsed and expanded alike) Host disclosure targets — a selection-owned → disclosure-owned ownership change recorded in why/host above; the fork's click-granularity classifier itself is unchanged. External review observation (PR #272): the adopted upstream resetTextSelection() initially had no caller in this repository; the Host now calls it exactly on a transcript window replacement, which is the path whose selection coordinates point into replaced content.

### X019 — Text no-op dispose inheritance shim

- Status: `SUPERSEDED`
- Category: `HARD_HOST_API`, `PUBLIC_COMPONENT_CONTRACT`
- Risk: `HIGH`
- Files: `src/components/text.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Text.dispose was a no-op solely so Loader's dispose override and super.dispose call typechecked. The inheritance edge was real, but the base no-op has been removed by an atomic Loader cleanup (PR2).

#### Changed surface

- Text.dispose(): void no-op (pre-retirement, removed in PR2)
- Loader.dispose override called stop and super.dispose (pre-retirement, removed in PR2)

#### Dependency map

**Vendor internal**
- Loader extended Text and called super.dispose in the pre-retirement local implementation.
- Audit note: This was an existing inheritance consumer, not unused code.

**Inheritance / structural**
- Loader -> Text.dispose -> super.dispose (pre-retirement edge, removed in PR2)
- Audit note: The required structural audit sample is present.

**Host**
- X007 lifecycle consumers can dispose Loader through the Component contract.
- Audit note: No direct host call to Text.dispose exists; X007 owns the Loader disposal edge.

**Public / extension**
- Component.dispose is optional and public component consumers may dispose a Loader instance.
- Audit note: Removing the shim did not remove Loader timer cleanup.

**Behavioral coupling**
- Loader.stop timer cleanup must remain exactly once
- Text no longer carries a dispose member (X019 retired in PR2)
- Audit note: The safe change is an atomic inheritance cleanup, not a REMOVED_UNUSED classification.

#### Guarding tests

- packages/pi-tui/test/dispose-lifecycle.test.ts: Loader cleanup and idempotency
- packages/pi-tui/test/layout.test.ts and test/extension/pi-component-compat.vitest.ts: component lifecycle contract

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `PARTIAL`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/text.ts
- packages/tui/src/components/loader.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream Text has no dispose member, and the local Text now matches upstream byte-identically. Loader disposal remains intentionally local under X007: Loader.dispose owns the timer cleanup directly without a base super call.

#### Retirement conditions

- Apply one atomic change: remove Text.dispose and remove Loader's super.dispose call while retaining Loader.dispose and timer cleanup.
- Run lifecycle, Loader timer, layout, surface compatibility, and typecheck gates before changing status.

#### Replacement mapping

- Text.dispose no-op + Loader super.dispose chain -> X007 Loader.dispose owner keeps timer-cleanup state directly -> packages/pi-tui/test/dispose-lifecycle.test.ts

#### Retirement evidence

- text.ts restored byte-identical to pinned upstream b79e4cc (blob 7a50e2721028d544f641ab5f66ef1b752ff6d1f7)
- Loader.dispose remains and calls stop() directly; no override keyword and no super.dispose() remain
- package typecheck green (no inheritance type errors after removing the base member)
- dispose-lifecycle tests green (Loader cleanup and idempotency)
- surface compatibility + divergence ledger + strict vendor diff + root build/typecheck/test:bundle green

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Retired in PR2: Text.dispose was removed and text.ts restored byte-identical to the pinned upstream. Loader keeps the real X007 timer cleanup directly (dispose -> stop -> clearInterval) without override/super.dispose; the X019 base-class shim is gone while Loader disposal remains intentionally local under X007.

### X020 — Editor clearHistory

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

When a session or workspace changes, the host must replace the prompt-history context and browsing state without reconstructing the editor.

#### Changed surface

- Editor.clearHistory clears entries and browsing state

#### Dependency map

**Vendor internal**
- Editor history entries, current browsing index, and draft callbacks are reset together.
- Audit note: Clearing only the array leaves stale browsing state.

**Inheritance / structural**
- TuiEditor owns an Editor instance and calls clearHistory during seat/session changes.
- Audit note: No subclass override of clearHistory was found.

**Host**
- src/tui/interaction/editor-seat-holder.ts session/workspace switch
- src/tui/interaction/tui-editor.ts host editor adapter
- Audit note: This is a direct replacement-editor/session seam.

**Public / extension**
- Editor public method used by host adapter; history callbacks remain part of X029.
- Audit note: The method is not an internal-only optimization.

**Behavioral coupling**
- old prompts cannot reappear after a session switch
- history browsing exits cleanly
- mode-aware draft state is not resurrected
- Audit note: A host-side rebuild is not equivalent because it changes editor seat identity and focus.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts:375-393 clearHistory entries and browsing-state reset
- packages/pi-tui/test/editor-history-keybindings.test.ts: history keybinding behavior
- test/extension/editor-seat-non-owning.vitest.ts and session/editor switch coverage

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has no clearHistory method or equivalent host seat reset operation.

#### Retirement conditions

- Provide an upstream or host-owned operation that clears history and browsing state without replacing the editor seat, then run session-switch and mode-history tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed direct host seat-holder use; KEEP HARD.

### X021 — Wrapped lines are foreground-balanced

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/utils.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Every wrapped physical line must close non-background ANSI attributes so styles do not leak into padding, table borders, or following rows while preserving the background across the wrapped segment.

#### Changed surface

- AnsiCodeTracker.getLineEndReset closes foreground and non-background attributes
- wrapSingleLine appends a final segment reset

#### Dependency map

**Vendor internal**
- wrapSingleLine, ANSI tracking, markdown rendering, and line padding share reset semantics.
- Audit note: The helper is used by multiple text and markdown paths.

**Inheritance / structural**
- None found (audited).
- Audit note: No inheritance edge; the coupling is shared utility behavior.

**Host**
- TranscriptFolder output feeds styled Markdown and host renderers
- table and panel borders follow wrapped content
- Audit note: transcript.ts owns fold/data/state; wrapping is performed by the shared utility and package/host renderers. The consumer is rendered output, not a direct method call.

**Public / extension**
- Extension renderers can return ANSI-styled lines consumed by the shared wrapper.
- Audit note: The utility's output reaches public component rendering.

**Behavioral coupling**
- foreground/bold/dim/etc. close at each physical line
- background remains open for cell padding
- OSC 8 and table borders do not leak
- Audit note: Upstream's partial markdown table reset is not equivalent to general wrap balancing.

#### Guarding tests

- packages/pi-tui/test/wrap-ansi.test.ts: foreground and background reset behavior
- packages/pi-tui/test/markdown.test.ts: inline-code style does not leak into table borders

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `PARTIAL`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/utils.ts
- packages/tui/src/components/markdown.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has table-cell style resets but does not balance all non-background attributes at every wrapped line boundary.

#### Retirement conditions

- Upstream must provide general wrap balancing for all tracked non-background attributes, not only markdown table cells.
- Run ANSI, markdown, OSC 8, and background-preservation tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Compared semantic reset behavior and recorded PARTIAL rather than ABSORBED_UPSTREAM.

### X022 — Editor public cursor synchronization setCursor

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host's replacement editor needs to restore a clamped line/column cursor without firing onChange, mutating history, or changing document text.

#### Changed surface

- Editor.setCursor line/column API
- grapheme-boundary clamping and repaint without onChange

#### Dependency map

**Vendor internal**
- setCursor uses editor line state, cursor clamping, and render invalidation without normal insertion side effects.
- Audit note: It is deliberately separate from setTextAndCursor (X023).

**Inheritance / structural**
- Host TuiEditor and SeatEditor adapters access the public method without a cast.
- Audit note: No override edge found.

**Host**
- src/tui/interaction/editor-seat-holder.ts replacement-editor fallback and cursor restore
- Audit note: The host cannot restore the cursor through a public upstream equivalent.

**Public / extension**
- Editor component public method and HostEditorAdapter optional capability.
- Audit note: The cursor API is part of a compatibility boundary.

**Behavioral coupling**
- requested position clamps to existing line and grapheme boundary
- onChange and undo/history remain untouched
- repaint is requested
- Audit note: A setter that fires normal edit callbacks is not equivalent.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: setCursor clamping and no onChange
- test/extension/editor-seat-non-owning.vitest.ts: replacement cursor handoff

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream exposes no public cursor synchronization method with the local side-effect-free contract.

#### Retirement conditions

- Provide an upstream public cursor setter with the same clamping, no-change, no-undo, and repaint semantics, then run seat handoff and cursor tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the replacement-editor host consumer and kept the seam active.

### X023 — Editor side-effect-free text/cursor staging

- Status: `ACTIVE`
- Category: `HARD_HOST_API`, `PUBLIC_COMPONENT_CONTRACT`
- Risk: `CRITICAL`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Declined editor replacement and seat handoffs need to install normalized text and a cursor without onChange, undo, history, or stale paste-marker side effects; staging must leave autocomplete state for the host to cancel conditionally after handoff.

#### Changed surface

- Editor.setTextAndCursor normalization and atomic staging
- paste registry pruning to markers surviving in staged text
- staging leaves autocomplete untouched while the host conditionally cancels stale completion after handoff

#### Dependency map

**Vendor internal**
- Editor document, cursor, history, undo stack, and paste registry are updated in one staging operation
- Autocomplete state is deliberately left untouched by setTextAndCursor
- Audit note: The pruning rule is part of marker ownership; stale-autocomplete cancellation belongs to the host handoff after staging.

**Inheritance / structural**
- Host TuiEditor/SeatEditor use the method through the editor adapter; no subclass override was found.
- Audit note: The public method avoids private casts.

**Host**
- src/tui/interaction/editor-seat-holder.ts declined-key replacement fallback and wire handoff
- host.cancelAutocomplete is conditionally called after staging when the dropdown/request is stale
- Audit note: The host transfers drafts between editor seats; Editor.setTextAndCursor itself does not cancel autocomplete.

**Public / extension**
- HostEditorAdapter optional staging capability
- Editor public text/cursor contract
- Audit note: Callers depend on absence of edit callbacks during staging.

**Behavioral coupling**
- line endings and tabs normalize
- no onChange/no undo/history push
- staging does not cancel autocomplete
- the host conditionally cancels stale dropdown/request after staging
- surviving paste markers still expand and orphaned entries are released
- Audit note: A plain setText plus cursor setter would not preserve normalization, marker pruning, and callback/undo side effects; autocomplete cancellation is an explicit host decision after staging.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: public staging and normalization
- test/extension/editor-registry.vitest.ts: declined fallback preserves autocomplete state and paste-registry pruning
- test/extension/editor-seat-non-owning.vitest.ts: seat handoff and host stale-autocomplete cancellation

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has no atomic side-effect-free text/cursor staging operation and no equivalent paste-registry pruning contract.

#### Retirement conditions

- Provide a public upstream staging operation with all normalization, transient-state, undo/history, and marker-pruning semantics.
- Run editor registry, seat handoff, public API, and lifecycle tests before replacing the method.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the old preservePasteRegistry option is superseded by this stronger canonical staging contract.

### X024 — Line-head selections copy without emoji-column indent

- Status: `SUPERSEDED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Fullscreen transcript lines reserve leading columns for a bullet/emoji. The historical physical-row copy removes only that synthetic padding, while mid-line spaces and residual real indentation survive the bounded strip. Since X081, the host transcript fullscreen view opts into logical copy and no longer uses this heuristic; X024 remains the compatibility rule for every other ScrollView and for unmarked/legacy rows.

#### Changed surface

- copySelectionToClipboard receives selection start metadata
- line-head-only removal of one to three synthetic spaces
- the heuristic applies only to non-opt-in ScrollViews and unmarked/legacy rows; the X081 transcript view bypasses it

#### Dependency map

**Vendor internal**
- Alt-screen selection coordinates and flattened copied text are combined before invoking the clipboard callback.
- Audit note: The column check must happen before metadata is discarded.

**Inheritance / structural**
- TuiAltScreen owns the native selection and copy path inherited from TuiBase.
- Audit note: No host subclass can recover startColumn from final text.

**Host**
- src/client/clipboard/copy.ts callback and fullscreen drag-copy UX
- Audit note: The host callback shape receives only final text.

**Public / extension**
- TuiAltScreen copySelection option is a public component contract.
- Audit note: The host cannot move this behavior to a string-only wrapper.

**Behavioral coupling**
- a single-row selection beginning at column zero strips synthetic padding in a non-opt-in view
- a selection beginning mid-line keeps its first-row leading spaces
- four or more real indentation spaces are not all stripped; residual indentation survives
- the host transcript fullscreen ScrollView opts into X081 and therefore bypasses this heuristic entirely
- Audit note: X024 survives only as the legacy physical-row fallback. X081 owns the transcript view logical projection, so the old per-row trim/strip no longer mutates supported transcript content; multi-row ANSI/wide-grapheme coverage remains in X081 tests.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: line-head and mid-line selection copy preserve painted leading spaces without stripping
- test/tui/fullscreen-transcript-selection.vitest.ts: X081 ScrollView selectionCopy:'logical' logical transcript copy

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream copySelection receives only flattened text and retains all leading spaces; neither the pinned baseline nor the audited upstream reference exposes selection start metadata for this rule.

#### Retirement conditions

- Product decision: no 1-3 cell line-head strip anywhere; non-logical and overlay selections copy painted characters verbatim.
- Fullscreen transcript copy remains owned by X081 ScrollView selectionCopy:'logical'.
- Recheck only if a future non-logical surface requires synthetic padding stripping and upstream exposes no exact copy hook.

#### Replacement mapping

- Fullscreen transcript logical copy -> X081 ScrollView selectionCopy:'logical' owner (guarded by test/tui/fullscreen-transcript-selection.vitest.ts)
- Non-logical ScrollView line-head copy -> upstream TuiAltScreen verbatim sliceByColumn API without 1-3 space stripping (guarded by packages/pi-tui/test/tui-alt-screen.test.ts)

#### Retirement evidence

- Deletion evidence: both X024 branches in packages/pi-tui/src/tui-alt-screen.ts were removed — the legacy fallback in getLogicalSelectionText now assigns sliced verbatim and getActiveSelectionText pushes sliced without the 1-3 space strip.
- Test evidence: the packages/pi-tui/test/tui-alt-screen.test.ts line-head selection case now asserts leading spaces are preserved, the mid-line control stays intact, and test/tui/fullscreen-transcript-selection.vitest.ts remains green.
- Gate evidence: fork typecheck, full fork tests, fork build, targeted Host tests, gate:pi-surface-compat, gate:pi-divergence-ledger, gate:pi-vendor-diff --strict, root build/typecheck/test:bundle and mise run check pass after deletion.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: PR 1 pre-revendor retirement audit: the two legacy line-head 1-3 space stripping branches were deleted and the default-view selection test now guards verbatim copy; X081 keeps logical transcript copy.

### X025 — Explicit tsdown build config and package rename

- Status: `ACTIVE`
- Category: `PACKAGING`
- Risk: `HIGH`
- Files: `tsdown.config.ts`, `src/native-module-path.ts`, `native/darwin/prebuilds/darwin-arm64/darwin-platform.node`, `native/darwin/prebuilds/darwin-x64/darwin-platform.node`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The vendored package has an XMoon package shell and must build from its own CWD without the root tsdown config shadowing it. Native self-reference must follow the package rename.

#### Changed surface

- package-local tsdown entry/output/declaration configuration
- TUI_PACKAGE_NAME native-module self-reference uses @xmoon76/pi-tui
- the pinned Darwin arm64/x64 prebuilds are vendored under native/darwin/prebuilds and copied by the root build into dist/native; Linux X11 and Windows prebuilds stay unvendored, and a missing prebuild still fails closed instead of loading another platform's binary

#### Dependency map

**Vendor internal**
- native-module-path resolves package metadata and optional native assets through the renamed package.
- native/darwin/prebuilds carries the exact pinned upstream arm64 and x64 Mach-O addons, byte-for-byte.
- Audit note: The package shell, source helper and vendored Darwin assets are coupled.

**Inheritance / structural**
- None found (audited).
- Audit note: No class inheritance dependency; build and package resolution are structural tooling contracts.

**Host**
- Root pnpm build invokes packages/pi-tui build before bundling the root package.
- Audit note: The published root artifact consumes the fork's generated dist.

**Public / extension**
- Root bundle and package exports resolve dist/index.mjs and declarations from the renamed private fork.
- Audit note: Package metadata is part of the install/build boundary.

**Behavioral coupling**
- building from packages/pi-tui is deterministic
- root tsdown does not shadow the fork config
- native lookup resolves the vendored Darwin prebuilds under the renamed scope and fails closed when the matching prebuild is absent
- Audit note: A source diff gate must not ignore this non-src divergence; the root build copies the pinned Darwin assets into the published dist.

#### Guarding tests

- packages/pi-tui/test/native-module-path.test.ts: renamed package lookup and graceful fallback
- pnpm --dir packages/pi-tui build and root bundle build
- scripts/tarball-smoke.mjs package/export and packed Darwin prebuild checks
- packages/pi-tui/test/native-platform.test.ts: the pinned Darwin arm64/x64 Mach-O files, the real Darwin helper load and opt-in clipboard text round-trip; the no-prebuild ELF/X11 packaging tests skip and the Linux clipboard degrades to undefined

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/native-module-path.ts
- packages/tui/package.json
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream package metadata and build contract use the Earendil scope/tooling. Copying them would break the private @xmoon76 package shell and root bundle build. Upstream also ships native/ prebuilds (including the linux X11 clipboard helper); the fork vendors only the pinned Darwin arm64/x64 Mach-O addons and keeps the Linux/Windows prebuilds unvendored under the degradation contract.

#### Retirement conditions

- Retire only if the package shell, package-local build configuration, output exports, and renamed native lookup are deliberately redesigned together.
- Run fork build, root build, declaration, tarball, and optional-native fallback checks.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Non-src packaging divergence was explicitly included in the structured ledger; the source diff gate will continue to ignore it while the ledger gate validates it. Re-verified at v1.5.0 (f9a26365): the package shell and the renamed self-reference are unchanged. The fork vendors only the pinned Darwin arm64/x64 prebuilds and still fails closed when the matching prebuild is absent; the Linux/Windows prebuilds remain unvendored.

### X026 — Injectable selection clipboard handler

- Status: `ABSORBED_UPSTREAM`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The former local clipboard seam is now provided by Earendil 0.84.4 through copySelection, copyOnSelect, and active-selection methods.

#### Changed surface

- Former local clipboard injection patch; current local source uses the upstream callback contract

#### Dependency map

**Vendor internal**
- TuiAltScreen selection and copy methods call the injected copySelection callback.
- Audit note: The behavior is now owned by the upstream implementation.

**Inheritance / structural**
- TuiAltScreen constructor options carry copySelection through the screen lifecycle.
- Audit note: No local replacement branch remains.

**Host**
- src/client/clipboard/copy.ts callback supplies host clipboard policy and Copied!/Copy failed feedback.
- Audit note: The host remains a consumer of the upstream seam, not of a local divergence.

**Public / extension**
- TuiAltScreen copySelection/copyOnSelect public options.
- Audit note: The absorbed API must remain covered by surface compatibility tests.

**Behavioral coupling**
- single and double selection copy behavior remains native
- host callback result controls feedback
- Audit note: Absorption is semantic because the current API and callback ordering match.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: selection/copy behavior
- test/client/transcript-reading.vitest.ts: fullscreen drag selection reaches the real clipboard policy and reports Copied!
- test/extension/pi-component-compat.vitest.ts: public surface

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Pinned upstream natively supplies the callback and selection controls required by the host; the local source matches that API and no extra patch is re-applied.

#### Retirement conditions

- Keep the upstream copy-selection API and verify the host callback path on each re-vendor.

#### Replacement mapping

- Former local clipboard patch -> upstream copySelection/copyOnSelect/active-selection API; host policy remains src/client/clipboard/copy.ts.

#### Retirement evidence

- Pinned source exposes all required callback and selection methods.
- Bundle clipboard tests pass through the upstream callback path without a local X026 patch.
- Gate evidence: fork typecheck, fork tests, generated-ledger validation, and strict source-diff coverage pass with the record absorbed.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Historical absorbed record rechecked against the pinned baseline and recorded Pi source. It remains a real host capability, but no longer a local divergence.

### X027 — fd directory typing does not rely on trailing separator (retired)

- Status: `REMOVED_UNUSED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/autocomplete.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Retired by product decision (post-PR272 DIV retirement plan, PR A). The former patch typed fd plain-text stdout lines with statSync so a BARE directory line (no trailing separator) still classified as a directory, and normalized result paths WITHOUT that separator so the provider never sliced a directory name. The helper, its walkDirectoryWithFd call site and the caller-side slicing exception were deleted, and packages/pi-tui/src/autocomplete.ts is upstream v1.1.0 verbatim again: fd lines are typed by the trailing separator alone. The surviving CombinedAutocompleteProvider (including its fd branch) is upstream-owned, and the host @-mention and /image paths use HostFilePort / ClientLocalDiscoveryDriver, so nothing consumes the removed classifier; this record is not a claim that the optional fd-backed provider path is unreachable.

#### Changed surface

- retired: typeDirectoryOutputLines stat-based directory classification (upstream inline trailing-separator typing is restored)
- retired: the provider path normalization that avoided slicing a directory line trailing separator

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: The retired helper had one vendor-internal caller (walkDirectoryWithFd), which uses upstream inline trailing-separator classification again; no other fork file referenced it.

**Inheritance / structural**
- None found (audited).
- Audit note: MentionProvider still wraps CombinedAutocompleteProvider but never participated in the retired classifier (the host passes fdPath=null); no override or inheritance edge depended on the local delta.

**Host**
- None found (audited).
- Audit note: Host completion is HostFilePort/discoverMention for @ and ClientLocalDiscoveryDriver for /image; src/tui/interaction/autocomplete/provider.ts constructs the upstream provider unchanged, so no host path consumed the removed classifier.

**Public / extension**
- None found (audited).
- Audit note: CombinedAutocompleteProvider stays public and still accepts an fd-backed path, now with upstream typing; no public or extension contract promised the removed stat-based classification.

**Behavioral coupling**
- None found (audited).
- Audit note: Deliberate product tradeoff: upstream types an fd line as a directory only when it carries a trailing separator (fd 10.2.0 does print `dir/`), so a bare directory line types as a file. The host never used the fd-backed provider path, so the host completion suites are the green evidence here. The restored upstream fd typing was also executed fd-enabled (an `fd` shim over the locally installed fdfind 10.2.0): the whole fd @ file suggestions block ran and passed, including the empty-@ directory typing, directory-ordering and symlink-directory cases.

#### Guarding tests

- retired: packages/pi-tui/test/autocomplete.test.ts is upstream v1.1.0 verbatim again (the typeDirectoryOutputLines describe block and its import were deleted rather than left asserting a removed mechanism)
- fd coverage in both states: the upstream fd @ file suggestions cases skip when no `fd` binary is on PATH (the local binary is `fdfind`, an upstream-owned environment gate that predates this PR) and pass 23/23 when an `fd` shim exposes fd 10.2.0 — including the empty-@ directory typing, directory-before-file ordering, symlink-directory and .git-exclusion cases
- surviving coverage (host routing): test/domain/file-completion-convergence.vitest.ts, test/domain/autocomplete-provider.vitest.ts, test/client/directory-completion.vitest.ts, test/app/image-arg-completion.vitest.ts, test/client/client-file-completion.vitest.ts, test/tui/shell-completion.vitest.ts

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/autocomplete.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: packages/pi-tui/src/autocomplete.ts matches the pinned v1.1.0 blob byte-for-byte: fd stdout lines are typed by a trailing separator and the provider slices that separator before building items. No local delta remains.

#### Retirement conditions

- Product decision: keep upstream trailing-separator typing; do not restore a stat-based classifier or a caller-side slicing exception.
- Recheck this record only if a future host consumer actually opts into an fd-backed provider path.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Deletion evidence: typeDirectoryOutputLines and both call sites are removed; the helper name, its import and the retired slicing exception have no live source or test reference.
- Source evidence: packages/pi-tui/src/autocomplete.ts and packages/pi-tui/test/autocomplete.test.ts match the pinned v1.1.0 blobs (diff empty).
- Gate evidence: fork typecheck, the targeted fork tests, gate:pi-vendor-diff --strict, gate:pi-divergence-ledger and the host completion suites pass with this record retired; the fd-gated fd @ file suggestions block (skipped by default because the local binary is named fdfind) also passes 23/23 fd-enabled via an `fd` shim over fdfind 10.2.0.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Retirement audit for the post-PR272 DIV retirement plan PR A. The relocationAudit NOT_MOVABLE decision naming this ID predates the retirement and is kept as a historical audit record.

### X028 — Fullscreen viewport boundary, pre-input, and search-reset seams

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `CRITICAL`
- Files: `src/tui-alt-screen.ts`, `src/components/scroll-view.ts`, `src/index.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host virtual transcript owns paging, search, and the jump-to-latest semantic action while the fork owns viewport mechanics. Boundary callbacks, pre-input interception, canScroll, clearSearch, and the virtual-history-aware jump-to-end indicator seams let both owners cooperate without duplicating the scroll implementation.

#### Changed surface

- onScrollBoundary for final unconsumed edge attempts
- onBeforeViewportInput before built-in Home/End/Page handling
- ScrollView.canScroll and host prompt-navigation fallthrough
- clearSearch and previous/next prompt routing
- shouldShowScrollToEndIndicator so a host virtual-history window keeps the jump-to-end label even while its local view follows the end
- onScrollToEndIndicator so a host can consume the label click and run its own semantic jump-to-latest instead of the local scrollToBottom fallback
- root re-export of the pure rendered search matcher and AltScreenSearchIndex (findAltScreenSearchMatches with AltScreenSearchMatch/AltScreenSearchSegment plus the indexed cache) so the host reuses the same ANSI/grapheme/cell occurrence geometry and corpus invalidation semantics the native fullscreen search uses instead of implementing a second Unicode column mapper

#### Dependency map

**Vendor internal**
- TuiAltScreen viewport listener, ScrollView scroll state, built-in search, and scrollbar edge detection share input ordering.
- Audit note: The seams are coupled to the primary scroll view, not arbitrary callbacks.

**Inheritance / structural**
- TuiAltScreen owns a ScrollView and routes its viewport input before component dispatch.
- Audit note: No host wrapper can reproduce the built-in scrollbar/viewport state safely.

**Host**
- src/tui-app.ts wires onBeforeViewportInput and onScrollBoundary, owns virtual transcript paging/Home/End, calls clearSearch for jumpLatest and prompt navigation, and wires scrollToEndIndicator/shouldShowScrollToEndIndicator/onScrollToEndIndicator to the semantic TranscriptWindowController state
- src/tui/components/transcript/search-presentation.ts consumes the root matcher export to decorate the host full-history search occurrences (weak/current styles, image lines untouched, visible width and stripped text preserved)
- src/tui-app.ts attaches the exported AltScreenSearchIndex to each live MessageComponentEntry so unchanged rendered lines reuse the native corpus/results cache
- Audit note: Host wires the callbacks and clearSearch; ScrollView.canScroll is consumed internally by TuiAltScreen as fallback state, not called by the host.

**Public / extension**
- TuiAltScreenOptions viewport callbacks, the scrollToEndIndicator/shouldShowScrollToEndIndicator/onScrollToEndIndicator options, and ScrollView.canScroll public component shape.
- root exports findAltScreenSearchMatches, AltScreenSearchIndex, and the AltScreenSearchMatch/AltScreenSearchSegment types.
- Audit note: The seams are part of compatibility tests.

**Behavioral coupling**
- only a primary viewport edge emits a boundary
- host pre-input can claim semantic keys before built-ins
- short transcripts let keys fall through to focused components
- jump-latest resets built-in search
- the jump-to-end label is host-forced for a virtual-history window and a host-consumed click skips the local scrollToBottom fallback
- the exported matcher computes the same occurrence segments as the native fullscreen search (query normalization, ANSI stripping, grapheme-safe columns)
- AltScreenSearchIndex reuses full matches only when rendered lines and the normalized query are unchanged, and rebuilds its corpus when rendered lines change
- Audit note: Restoring upstream can silently consume navigation keys or bypass virtual transcript ownership.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: boundary, overscroll, page, scrollbar, search reset, and host-forced/host-consumed jump-to-end indicator
- packages/pi-tui/test/tui-shrink.test.ts and ScrollView canScroll coverage
- test/app/home-end-keys.vitest.ts: bundle Home/End ownership and the fullscreen jump-to-latest indicator
- test/domain/transcript-search-presentation.vitest.ts: host consumes the root matcher (ANSI/CJK/wrap, current vs weak style, width/text preserved)
- packages/pi-tui/test/tui-alt-screen.test.ts: root export constructs AltScreenSearchIndex
- test/app/transcript-search-performance.vitest.ts: Host per-message index lookup/result-cache reuse and rendered-line invalidation

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- packages/tui/src/components/scroll-view.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream lacks the host callbacks and canScroll seam; its built-in viewport behavior cannot express virtual transcript paging or host pre-input ownership.

#### Retirement conditions

- Provide an upstream listener/viewport contract that maps edge, pre-input, search reset, canScroll, and prompt navigation semantics one-for-one.
- Run fullscreen interaction and host virtual transcript tests before any replacement.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Rechecked the viewport seams, the short-transcript fallthrough, and the added pure-matcher/index root export consumed by the host search highlight/cache; KEEP HARD. PR 1: removed the stale src/alt-screen-search.ts file entry; that file matches the pinned v1.5.0 upstream blob and carries no X028 divergence.

### X029 — Editor history callbacks

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host must preserve !/!! input mode across prompt recall and history-draft browsing. Recall, save, and restore callbacks provide the mode-aware history contract.

#### Changed surface

- onRecall callback
- onHistoryDraftSave callback
- onHistoryDraftRestore callback

#### Dependency map

**Vendor internal**
- Editor history navigation invokes callbacks at recall and draft transitions in a defined order.
- Audit note: The callbacks are attached to internal history branches.

**Inheritance / structural**
- TuiEditor assigns the callback properties on its Editor instance.
- Audit note: No private cast is used for these callbacks.

**Host**
- src/tui/interaction/tui-editor.ts mode-aware history adapter
- src/tui/interaction/editor-seat-holder.ts draft handoff
- Audit note: The host stores and restores mode metadata outside the vendor document.

**Public / extension**
- Editor public callback properties are consumed by the host adapter.
- Audit note: Third-party editor subclasses could observe the same public shape.

**Behavioral coupling**
- recall round-trips mode
- history draft save/restore does not turn mode prefixes into document text
- up/down browsing remains compatible
- Audit note: A generic history API without mode callbacks is only partial.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: editor history callbacks and keybindings
- test/tui/editor-input-mode.vitest.ts: !/!! mode round-trip

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has no mode-aware history callback properties; Kimi's similar callbacks are design evidence, not upstream equivalence.

#### Retirement conditions

- Provide a public history event/callback contract that preserves mode metadata and draft transitions, then run editor and host mode round-trip tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed callbacks are direct host API consumers and not removed kimi-only residue.

### X030 — decodePrintableKey root re-export

- Status: `ABSORBED_UPSTREAM`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/index.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host imports decodePrintableKey from the package root for editor mode parsing, footer configuration, and keybinding UI. The implementation remains in keys.ts; this divergence is the public re-export.

#### Changed surface

- index.ts root export of decodePrintableKey

#### Dependency map

**Vendor internal**
- Vendor Editor imports decodePrintableKey relatively from keys.ts; it does not depend on the root re-export.
- Audit note: Internal and root consumers were distinguished.

**Inheritance / structural**
- None found (audited).
- Audit note: No inheritance edge; the contract is package entry export shape.

**Host**
- src/tui/interaction/tui-editor.ts !/!! printable parsing
- src/tui/footer/configurator.ts
- src/tui/keybindings/ui/list.ts
- Audit note: The TuiEditor consumer was explicitly included in this audit.

**Public / extension**
- Package root export map exposes the decoder to host and public integrations.
- Audit note: The host cannot deep-import the private keys.ts path through the exports map.

**Behavioral coupling**
- root import resolves the same decoder as the relative internal path
- printable key parsing stays consistent across editor and configuration UI
- Audit note: Moving or copying the function could create two decoder implementations.

#### Guarding tests

- packages/pi-tui/test/keys.test.ts: root decodePrintableKey export and decoder behavior
- test/tui/editor-input-mode.vitest.ts: !/!! mode codec behavior
- test/extension/keybinding-integration.vitest.ts and footer configurator tests

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/index.ts
- packages/tui/src/keys.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.12.0 commit 84eddd7bb8 exports decodePrintableKey from the package root with the same declaration/implementation as the fork re-export; the local root-export divergence no longer exists.

#### Retirement conditions

- Upstream must export the same decoder from its package root with compatible declarations, or a deliberate package API migration must update every root consumer and compatibility fixture.
- Do not replace this with a host copy while the package exports map remains root-only.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- U1 145f6b3a1f9239e82e587ad60a17290227ae1b55 src/index.ts:100 exports decodePrintableKey identically; the fork-local X030 hunk was removed.
- Deletion/build/test evidence: the v1.12.0 candidate passed pnpm --dir packages/pi-tui typecheck, pnpm --dir packages/pi-tui test (1681 tests, 0 failures) and pnpm --dir packages/pi-tui build.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: ABSORBED_UPSTREAM at v1.12.0: upstream commit 84eddd7bb8 added the root export decodePrintableKey exactly at the local hunk location; host consumers (editor mode parsing, footer configurator, keybinding UI) keep importing the package root unchanged. Verified by fork typecheck/test/build on the candidate.

### X031 — CJK URL boundary tokenizer

- Status: `SUPERSEDED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/components/markdown.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Marked GFM autolinks can absorb CJK or full-width punctuation after a bare URL. The official v1.5.0 MarkdownTokenizer stops the bare URL at that first punctuation character. The Owner explicitly retired the previous fork rule that kept a balanced full-width parenthetical inside the bare URL, so the visible loss is deliberate and recorded, not an equivalence claim.

#### Changed surface

- retired: fork CjkBoundaryUrlTokenizer/full-width balanced-parenthesis rule
- replacement: upstream MarkdownTokenizer.url CJK punctuation boundary

#### Dependency map

**Vendor internal**
- The Markdown component now registers the official v1.5.0 MarkdownTokenizer; no fork tokenizer class remains.
- Audit note: The whole custom tokenizer and its parser registration were deleted; the file matches the pinned v1.5.0 blob.

**Inheritance / structural**
- Markdown wraps marked output without a host subclass override.
- Audit note: No structural consumer found beyond the component path; the replacement is the official tokenizer inside the same component.

**Host**
- TranscriptFolder output and message renderers display Markdown containing CJK URLs.
- Audit note: The Host transcript renders the component output; the production-shaped /issues/521（说明） case is proved at the real TuiApp transcript sink.

**Public / extension**
- Public Markdown component/render path consumes marked tokens.
- Audit note: Rendered href/text remain observable; the OSC 8 target stops before the CJK punctuation.

**Behavioral coupling**
- bare URLs stop at the first CJK punctuation character, including full-width parentheses
- explicit Markdown links and angle autolinks still carry CJK punctuation
- raw Session/copy source text is not rewritten
- Audit note: Owner-approved visible change: a bare URL with balanced full-width parentheses now terminates before the parenthesis.

#### Guarding tests

- packages/pi-tui/test/markdown.test.ts: official v1.5.0 CJK punctuation matrix over bare URLs, CJK paths, explicit links and angle autolinks
- packages/pi-tui/test/markdown.test.ts: the production-shaped /issues/521（说明） target stops at the parenthesis and the following text stays visible
- test/domain/transcript-rendering.vitest.ts: the real assistant transcript sink emits the same OSC 8 target and keeps the raw Session text unchanged

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/markdown.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: U1 official tokenizer truncates bare URLs at the first CJK punctuation; prior local implementation admitted matched full-width parentheses. Owner approved the changed visible behavior; semantic equivalence NO.

#### Retirement conditions

- Remove custom tokenizer, keep official parser, prove OSC8 and preservation of following visible text, run package/root/typecheck/ledger/diff gates

#### Replacement mapping

- fork bare-URL balanced-fullwidth tokenizer -> official MarkdownTokenizer.url (packages/pi-tui/src/components/markdown.ts), selected U1 bare-URL punctuation behavior; tests: packages/pi-tui/test/markdown.test.ts upstream CJK punctuation/OSC8 and /issues/521（说明）

#### Retirement evidence

- Deletion: findCjkUrlBoundary/CjkBoundaryUrlTokenizer and their markdownParser registration were removed; packages/pi-tui/src/components/markdown.ts now equals the pinned v1.5.0 blob (strict vendor diff gate).
- Tests: the official URL matrix and the /issues/521（说明） OSC8 regression pass in the fork package lane; the assistant transcript sink test proves the same target through TuiApp and leaves the raw Session text unchanged.
- Owner decision (2026-11-07 execution plan): retire X031 and adopt the official bare-URL punctuation behavior, accepting that balanced full-width parentheses in a bare URL leave the link target.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: The pinned v1.5.0 MarkdownTokenizer was read directly, the old fork hunk is absent from the candidate, and the official behavior is proved by the URL matrix plus the production-shaped OSC8 sink test. X031 is SUPERSEDED by Owner decision, not absorbed upstream.

### X032 — Container.render width clamp

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/tui.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A non-positive width must be clamped before it reaches component repeat/padding logic so narrow or transient geometry cannot crash the whole render tree.

#### Changed surface

- Container.render clamps width to at least one column

#### Dependency map

**Vendor internal**
- Container width is passed to every child component render and layout helper.
- Audit note: The entry-point clamp protects the whole component tree.

**Inheritance / structural**
- Container is the base for Box/Stack and host component containers.
- Audit note: Inherited render paths receive the clamped width.

**Host**
- Host narrow terminal and responsive overlay layouts can transiently produce zero or negative grants.
- Audit note: The host supports narrow terminals and resize rebuilds.

**Public / extension**
- Extension components are rendered under Container-owned widths.
- Audit note: The defensive boundary protects third-party components too.

**Behavioral coupling**
- width 0 and negative widths become one
- positive widths are unchanged
- child rendering does not receive invalid repeat counts
- Audit note: This is defense-in-depth even where the normal host minimum is larger.

#### Guarding tests

- packages/pi-tui/test/tui-render.test.ts: width 0, -3, and 5 clamp behavior
- test/extension/component-kit.vitest.ts and narrow host render suites

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream passes non-positive Container widths to child rendering; it does not provide the local entry-point clamp.

#### Retirement conditions

- Retire only if every supported geometry path guarantees a positive width before Container.render and direct negative-width regressions remain covered.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Kept as a cheap whole-tree defensive boundary; no behavior cleanup was attempted.

### X033 — Overwide rendered lines are truncated, not fatal

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/tui-main-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Host components can produce a line one or more columns wider than a transient terminal width. The main screen must truncate it instead of throwing and taking down the TUI.

#### Changed surface

- overwide non-image line truncation to terminal width
- truncate-before-segment-reset ordering

#### Dependency map

**Vendor internal**
- TuiMainScreen line processing, ANSI segment reset, kitty image scan, and differential render cache share processed-line output.
- Audit note: X033 and X035 are separate ownership records over the same processing pass.

**Inheritance / structural**
- TuiMainScreen extends the screen base and processes all rendered component lines.
- Audit note: No host subclass can catch a throw after the screen processing path.

**Host**
- Host narrow-terminal layouts, transcript cards, and wide graphemes.
- Audit note: The host deliberately supports responsive and 40-column surfaces.

**Public / extension**
- Extension renderer output is passed into the same main-screen line processor.
- Audit note: A plugin can produce an overwide grapheme or styled line.

**Behavioral coupling**
- overwide ordinary lines are clipped rather than fatal
- reset is appended after the truncation slice
- image line behavior remains separate
- Audit note: Changing only the throw to a slice before reset can leak styles.

#### Guarding tests

- packages/pi-tui/test/tui-render.test.ts: overwide, styled, CJK, and reset ordering
- test/extension/component-kit.vitest.ts and narrow host render coverage

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-main-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream throws on overwide rendered lines; local processing truncates before appending the complete segment reset.

#### Retirement conditions

- Retire only if upstream accepts overwide lines without fatal termination and preserves truncation/reset/image ordering.
- Run narrow-width and styled-line regressions across the cold and cached processing paths.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the reset ordering and its cross-dependency with X035; kept active.

### X034 — wordWrapLine single-grapheme overwide guard

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

An atomic grapheme wider than the available width cannot be split. The guard prevents recursive rewrapping from overflowing the call stack; X033 clips the eventual screen line.

#### Changed surface

- wordWrapLine sub-grapheme width check before recursive wrapping

#### Dependency map

**Vendor internal**
- Editor draft wrapping, cursor row mapping, and main-screen truncation depend on the overwide grapheme result.
- Audit note: The guard is inside Editor's recursive wrapping helper.

**Inheritance / structural**
- TuiEditor uses the vendor Editor wrapping implementation through composition/subclassing.
- Audit note: No independent host wrapper can prevent recursion once the helper is called.

**Host**
- Host editor at widths 1-8 and responsive draft/editor seats.
- Audit note: CJK and ZWJ drafts exercise the boundary.

**Public / extension**
- Editor render behavior is visible to host and editor integrations.
- Audit note: The helper itself is private but its rendering contract is public.

**Behavioral coupling**
- wide CJK/ZWJ grapheme produces one chunk
- no RangeError from recursive wrapping
- cursor and line rendering remain usable at narrow widths
- Audit note: The one-column overflow is intentionally handled by X033.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: wordWrapLine and narrow Editor rendering at widths 1-8
- packages/pi-tui/test/tui-render.test.ts: narrow screen clipping

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream recursively rewraps a single overwide grapheme and can overflow the stack; it does not provide the local base case.

#### Retirement conditions

- Retire only with an upstream grapheme-aware base case that preserves narrow Editor rendering and cursor mapping, then run CJK/ZWJ width tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Kept active because the failure is an editor-internal recursion hazard, not an absence of host imports.

### X035 — Per-frame processed-line reuse

- Status: `ACTIVE`
- Category: `PERF_HOST_DEPENDENT`
- Risk: `HIGH`
- Files: `src/tui-main-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Steady transcript frames should process only changed rendered line values. The host keeps component render arrays stable as a useful render optimization, while the main-screen cache itself compares primitive string values and can reuse equal fresh strings too.

#### Changed surface

- prepareFrame Step 6 thin viewport-row processed-line reuse: previousPreparedInputs compares the exact prepared input row and previousLineImageRows/SixelRows keep image rows out of reuse; width changes and overlay frames invalidate it
- cache invalidation on width/state restore and previousPreparedInputs cleared when a skipped prefix cannot be represented

#### Dependency map

**Vendor internal**
- TuiMainScreen differential processing, image-id scanning, truncation/reset, and TuiBase render state restoration share cache validity.
- Audit note: The cache is invalidated on width changes and state resets.

**Inheritance / structural**
- TuiMainScreen compares each rendered line value with the previous line value; component-array identity is not required for the string cache hit.
- Audit note: The contract is value-based for strings, not reference-based.

**Host**
- src/tui-app.ts BulletedComponent and ThinkingCompactComponent return stable arrays as an upstream render optimization
- long transcript and streaming spinner frames
- Audit note: Host stability helps avoid upstream render work, but is not the proof of the main-screen line-cache hit.

**Public / extension**
- Extension renderer components enter the same line-processing pipeline.
- Audit note: The cache behavior is observable through rendered output and performance, not a public cache method.

**Behavioral coupling**
- steady equal line values write no changes
- fresh arrays with equal primitive strings also hit the cache
- width changes invalidate reuse
- cached and cold paths both truncate/normalize/reset equivalently
- kitty image IDs remain aligned
- Audit note: Upstream BoundedTerminalWriter solves output-string size, not this per-frame reuse contract.

#### Guarding tests

- packages/pi-tui/test/tui-render.test.ts: TUI line reuse (CountingTuiMainScreen above-viewport/partial-prepare suite) and X035 per-frame processed-line reuse tests
- packages/pi-tui/test/render-preprocess-bench.ts: 1k-10k line benchmark
- X035 Entry Gate Path B evidence in retirement.evidence (9 rounds x 11 workloads, 100% hash equality, dirty-100pct control 1.0006x)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-main-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.12.0 #12991 prepareFrame reuses unchanged rows above the screen by raw-line equality and writes SEGMENT_RESET at write time. The fork keeps that upstream base and adds a thin viewport-row reuse in Step 6 keyed by previousPreparedInputs (plus width/overlay/image-row guards); upstream still prepares every bottom-screen row each frame.

#### Retirement conditions

- Retire only if upstream prepareFrame also reuses unchanged plain viewport rows with equivalent overlay/image/width guards and the same steady-frame performance across the X035 workloads.
- Run the X035 Entry Gate (scripts/bench/div-cache-ab.mts, 9 paired rounds x 11 workloads) and the TUI line reuse/X035 tests before removal.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- X035 v1.12.0 Entry Gate (2026-12-29) — scripts/bench/div-cache-ab.mts, 9 Latin-square paired rounds x all 11 X035_WORKLOADS, U1_ONLY (Candidate A, U1 #12991 prepareFrame only) vs U1_PLUS_VIEWPORT (Candidate B, + thin viewport-row reuse in Step 6). 32-bit FNV terminal write-stream hashes identical across variants and rounds for all 11 workloads. Per-workload medians U1_ONLY / U1_PLUS_VIEWPORT: steady-1k 4.760/4.379ms = 1.0871x paired 1.0863x sign 9/9 hash 1423375896; steady-5k 14.293/13.882ms = 1.0296x paired 1.0272x sign 9/9 hash 256865656; steady-10k 28.303/28.334ms = 0.9989x paired 0.9993x sign 4/9 hash 3149348564; dirty-1pct 23.150/22.550ms = 1.0266x paired 1.0183x sign 6/9 hash 929068850; dirty-10pct 108.663/108.435ms = 1.0021x paired 1.0045x sign 6/9 hash 533143616; dirty-100pct control 818.158/817.672ms = 1.0006x paired 0.9995x sign 4/9 hash 1417586711; corpus-ascii 14.636/14.300ms = 1.0235x paired 1.0249x sign 8/9 hash 2166680352; corpus-wide 15.802/13.851ms = 1.1408x paired 1.1487x sign 9/9 hash 1280582725; append-shrink 52.642/54.193ms = 0.9714x paired 1.0052x sign 5/9 hash 3358576851; kitty-move 17.933/17.464ms = 1.0268x paired 1.0286x sign 7/9 hash 1123694711; width-resize 19.108/18.867ms = 1.0127x paired 1.0212x sign 6/9 hash 535942541. Control within [0.95x,1.05x]; Path B predicate met on x035-corpus-wide (1.1408x > 1.10x, sign 9/9 >= 8/9). asciiVisibleWidthEarlyExit was dropped because corpus-ascii was 1.0235x <= 1.05x. Temporary temp/x035-ab/ snapshots and raw output were deleted after recording.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: KEEP PERF CONTRACT (Entry Gate Path B at v1.12.0). Upstream #12991 reuses above-viewport rows; the fork adds only the thin viewport-row reuse in prepareFrame Step 6 with previousPreparedInputs and overlay/image/width guards. Entry Gate proved a 1.1408x median (paired 1.1487x, 9/9 sign) advantage on x035-corpus-wide with identical output hashes and a clean 100%-dirty control; asciiVisibleWidthEarlyExit was removed (corpus-ascii 1.0235x). Re-verified the X078 skip-prefix merge ordering and X073 SIXEL guards on the new prepareFrame base.

### X036 — FOCUS_IN and FOCUS_OUT reach app listeners

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Fullscreen focus reports must clean up native selection on FOCUS_OUT while still reaching app-level listeners for notification suppression and clipboard/image tracking.

#### Changed surface

- viewport focus handler performs cleanup then returns undefined for FOCUS_IN/FOCUS_OUT

#### Dependency map

**Vendor internal**
- Alt-screen viewport focus cleanup and TuiBase/app input listener fan-out share the listener result.
- Audit note: Cleanup and passthrough must happen in that order.

**Inheritance / structural**
- TuiAltScreen inherits TuiBase listener dispatch and installs the viewport listener.
- Audit note: No host workaround can observe a consumed report.

**Host**
- TuiApp.routeInput/handleInput focus tracking
- notification and clipboard-image focus policy
- Audit note: The app listener is registered above the viewport path.

**Public / extension**
- App input listener registration is a host/extension-adjacent input contract.
- Audit note: Raw focus reports remain internal to the screen but fan-out is observable.

**Behavioral coupling**
- FOCUS_OUT clears alternate-screen selection
- FOCUS_IN and FOCUS_OUT are still observed by app listeners
- the app listener passthrough is ordered after alternate-screen cleanup
- Audit note: The divergence is an alternate-screen cleanup/passthrough contract; no main-screen FOCUS handler parity claim is made.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: app listener observes both focus reports and selection cleanup remains
- test/app/focus-ui.vitest.ts and notification focus behavior

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream consumes both focus reports inside the alt-screen viewport handler; local behavior cleans up FOCUS_OUT and passes both reports through.

#### Retirement conditions

- Retire only when upstream provides equivalent cleanup plus app-listener fan-out on the alternate screen, then run focus and notification tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the passthrough is required after cleanup and is not safely movable to a host text/search layer.

### X037 — Editor-owned submit binding tui.editor.submit

- Status: `ACTIVE`
- Category: `HARD_HOST_API`, `PUBLIC_COMPONENT_CONTRACT`
- Risk: `CRITICAL`
- Files: `src/keybindings.ts`, `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Editor submission must be remappable without changing plain Input submission. The editor binding is also shared by the backslash-Enter fallback.

#### Changed surface

- process-global tui.editor.submit binding definition
- Editor submit and backslash-enter checks use the editor binding
- the editor keeps its Ctrl+Home/End bindings (tui.editor.cursorLineStart/cursorLineEnd) that upstream v1.1.0 dropped while moving the viewport shortcuts onto tui.altScreen.top/bottom, so the host's Home/End 'viewport' preset still reaches the editor

#### Dependency map

**Vendor internal**
- Editor submit branch, backslash-enter fallback and keybinding registry share tui.editor.submit.
- Audit note: All three Editor paths must move together.

**Inheritance / structural**
- TuiEditor is a host subclass/composition boundary over the vendor Editor; keybinding names are structural process-global state.
- Audit note: A host interception cannot reproduce all internal branches safely.

**Host**
- src/tui/keybindings/manager.ts onEditorSubmitSync
- src/tui-app.ts editorAccepts inventory and dispose-time default restore
- src/tui/keybindings/definitions.ts
- Audit note: The host remaps editor submission while keeping tui.input.submit at enter.

**Public / extension**
- Editor public submit behavior and keybinding contract
- Stable/Advanced editor integrations observe submit semantics
- Audit note: The dedicated binding prevents configuration leakage into plain Inputs.

**Behavioral coupling**
- submit: ctrl+x affects Editor but not question/search Input
- physical Enter under a remapped binding is distinguished from the remapped chord
- backslash-enter uses the effective editor submit keys
- Audit note: A host-only interception would bypass or duplicate the Editor's internal submit semantics.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: editor submit binding split
- test/extension/keybinding-integration.vitest.ts: anti-pollution and default restore
- packages/pi-tui/test/keybindings.test.ts: binding registry
- packages/pi-tui/test/keybindings.test.ts: tui.editor.cursorLineStart keeps ctrl+home while tui.altScreen.top moves to ctrl+home (the host Home/End preset contract)
- test/app/home-end-keys.vitest.ts: live editor/viewport behavior and persistence of both Home/End presets

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/keybindings.ts
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.1.0 has only tui.input.submit (no editor-only binding) and moved the viewport shortcuts onto Ctrl+Home/End by dropping tui.editor.cursorLineStart/End's Ctrl+Home/End keys; the fork keeps both the editor-only submit binding and the editor Ctrl+Home/End bindings the host's Home/End 'viewport' preset depends on.

#### Retirement conditions

- Upstream must provide a per-editor binding/action consumed by submit and the backslash-enter fallback.
- Run anti-pollution, remap, history and editor input tests before changing either half.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: KEEP HARD. Both the binding definition and the editor call sites are required; the former X038 cross-audit no longer applies (X038 was retired in PR B). Re-verified at v1.1.0 (abe508e1): the editor submit split is unchanged upstream, and the upstream Home/End rebinding was reconciled so the host's two presets keep working.

### X038 — PasteBurst non-bracketed paste fallback (retired)

- Status: `REMOVED_UNUSED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/paste-burst.ts`, `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Retired by product decision (post-PR272 DIV retirement plan, PR B). The former fallback inferred a paste from timing alone: eight or more single printable characters within 8ms made the editor turn the following physical Enter into a newline instead of submitting, and the typing remained the only paste evidence. The product decision is that rapidly typed characters followed by a submit key must behave like normal typing and submission, so src/paste-burst.ts is deleted, the Editor pasteBurst state, the disablePasteBurst option and the setDisablePasteBurst setter are removed, and the submit branch no longer converts a physical Enter into a newline. Real bracketed paste (CSI 200~/201~), the X004A paste-marker registry, undo/redo (X004B) and the editor-owned submit binding (X037) are unchanged; no replacement heuristic was added, and lost bracketed-paste markers are deliberately no longer compensated for.

#### Changed surface

- retired: the PasteBurst single-character timing detector (src/paste-burst.ts deleted)
- retired: the Editor disablePasteBurst option, the disablePasteBurst field and the setDisablePasteBurst setter
- retired: the physical-Enter suppression branch inside the tui.editor.submit handling (X037 remapping itself is untouched)
- retired: the pasteBurst reset/feed calls in the input loop and the two printable-insertion branches

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: The only vendor-internal consumer was Editor (field, setter, input-loop reset and the two printable-insertion feeds, plus the submit branch); no other fork file imported PasteBurst, and src/paste-burst.ts is deleted.

**Inheritance / structural**
- None found (audited).
- Audit note: The retired state lived entirely in Editor. src/tui/interaction/tui-editor.ts:150 extends Editor and forwards every keystroke through super.handleInput (line 415) while constructing it without the option (line 175), so the host editor inherited the fallback enabled by default and never called the setter; the inherited behavior is deleted with the implementation, so no super/override edge needs migration.

**Host**
- None found (audited).
- Audit note: The retired fallback WAS reachable on the host submit path by inheritance: src/tui-app.ts:3454 constructs TuiEditor, which extends Editor and forwards every keystroke through super.handleInput, and the host never passed the disablePasteBurst option, so the fallback was enabled by default. No host module imported PasteBurst or called the setter, but the retirement is a product decision to drop that reachable host behavior (rapid typing followed by Enter now submits), not a no-consumer finding, and no host code needs migration because the implementation is deleted.

**Public / extension**
- None found (audited).
- Audit note: PasteBurst is not exported from the package entry, and the disablePasteBurst constructor option belonged to the private vendored Editor; the published extension surface exposes its own structural autocomplete/editor types and never this option.

**Behavioral coupling**
- None found (audited).
- Audit note: Deliberate product tradeoff: a rapid plain-character stream followed by a physical submit key now submits the complete draft instead of inserting a newline; terminals or multiplexers that expose only undifferentiated keystrokes no longer receive a paste fallback. True bracketed paste keeps its multiline text and undo behavior.

#### Guarding tests

- retired: the describe("paste-burst fallback (X038)") suite in packages/pi-tui/test/editor.test.ts is deleted together with its opt-out, runtime-toggle and X037-cross cases
- replacement regression: packages/pi-tui/test/editor.test.ts pins the retired behavior as a negative control — eight or more rapidly injected printable characters followed by a physical Enter submit exactly once with the original text and never substitute a newline, and a remapped submit chord still submits once (X037)
- surviving coverage: the independent describe("editor submit binding split (X037)") suite plus the host submit/keybinding suites (test/extension/keybinding-integration.vitest.ts, test/tui/editor-input-mode.vitest.ts, test/client/shell-editor-mode.vitest.ts)
- surviving coverage (real paste): the bracketed-paste and paste-marker/undo suites (X004A/X004B) plus test/client/shell-editor-mode.vitest.ts and test/tui/editor-input-mode.vitest.ts host normalization cases

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The pinned v1.1.0 baseline has no PasteBurst module and no paste-burst state in the Editor input loop or submit branch; the retired regions of packages/pi-tui/src/components/editor.ts now match the upstream handling (a submit-binding match submits, backslash-Enter still inserts a newline, disableSubmit still returns early). The other local divergences that share this file (X004A/X004B, X037, X050, X051 and friends) are untouched, so the comparison is region-scoped.

#### Retirement conditions

- Product decision: no timing-based paste inference and no opt-out toggle; do not re-add a PasteBurst-like heuristic or a substitute API.
- True bracketed paste (CSI 200~/201~) and the X004A paste-marker registry remain the only paste contract.
- Recheck this record only if upstream ships an equivalent fallback plus an opt-out contract and the product reverses the decision.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Deletion evidence: src/paste-burst.ts is absent, and the PasteBurst import, class file, disablePasteBurst option/field, setDisablePasteBurst setter, onPlainChar feeds, reset call and Enter-suppression branch have no live source, test or documentation reference.
- Source evidence: the retired regions of packages/pi-tui/src/components/editor.ts match the pinned v1.1.0 handling, and upstream has no paste-burst module at all.
- Gate evidence: fork typecheck, the fork editor suite (including the new negative regression), the host editor/keybinding suites, gate:pi-vendor-diff --strict and gate:pi-divergence-ledger pass with this record retired.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Retirement audit for the post-PR272 DIV retirement plan PR B. An earlier removal of this behavior was reverted because it was judged from host imports; this retirement is a recorded product decision, not a no-consumer finding, and the true bracketed-paste path stays covered.

### X039 — WIDTH_CACHE_SIZE 4096

- Status: `ABSORBED_UPSTREAM`
- Category: `PERF_HOST_DEPENDENT`
- Risk: `MEDIUM`
- Files: `src/utils.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

CJK-heavy host transcripts and width/theme invalidation bursts are intended to benefit from a 4096-entry non-ASCII width cache; the upstream 512-entry FIFO may thrash in those bursts, pending an isolated benchmark.

#### Changed surface

- WIDTH_CACHE_SIZE constant 4096 instead of 512

#### Dependency map

**Vendor internal**
- visibleWidth, wrapping, layout measurement, and render preprocessing share the non-ASCII width cache.
- Audit note: The cache is global utility state with bounded eviction.

**Inheritance / structural**
- None found (audited).
- Audit note: No inheritance edge; all width callers use the utility.

**Host**
- CJK-heavy transcript, Markdown, fullscreen, and theme invalidation paths.
- Audit note: The consumer is measured burst workload.

**Public / extension**
- Extension-rendered text uses visibleWidth indirectly.
- Audit note: No public cache API is exposed.

**Behavioral coupling**
- cache remains bounded
- a larger working set is intended to reduce repeated CJK measurement
- width results remain identical
- Audit note: The current render-preprocess benchmark targets X035 and contains incidental CJK lines; it does not establish a 4096-versus-512 result for X039. Removal must be decided by an isolated benchmark, not import search.

#### Guarding tests

- packages/pi-tui/test/layout.test.ts and wrap-ansi.test.ts: width correctness
- packages/pi-tui/test/visible-width.test.ts: width cache behavior

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/utils.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.12.0 commit 8577533cf1 sets WIDTH_CACHE_SIZE = 4096 and documents the long-transcript eviction rationale; the local 4096 value is identical and the local comment/hunk was replaced by the upstream text.

#### Retirement conditions

- Run a repeatable CJK burst benchmark across cold, theme-change, and width-change paths.
- Retire only if 512 or an upstream replacement is no worse within the agreed performance budget.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- U1 145f6b3a1f9239e82e587ad60a17290227ae1b55 src/utils.ts:52 sets const WIDTH_CACHE_SIZE = 4096; the local X039 hunk was removed.
- Stale scripts/bench/div-cache-ab.mts X039_WORKLOADS and X039 probe family were deleted with the retirement.
- Deletion/build/test evidence: pnpm --dir packages/pi-tui typecheck, pnpm --dir packages/pi-tui test (1681 tests, 0 failures) and pnpm --dir packages/pi-tui build passed on the v1.12.0 candidate.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: ABSORBED_UPSTREAM at v1.12.0: upstream 8577533cf1 raised WIDTH_CACHE_SIZE to 4096 with the same long-transcript rationale previously carried by X039; the fork now keeps upstream utils.ts verbatim for this constant.

### X040 — Input.setValue cursor placement

- Status: `SUPERSEDED`
- Category: `PUBLIC_COMPONENT_CONTRACT`
- Risk: `HIGH`
- Files: `src/components/input.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Prefilled query and draft inputs should place the cursor at the end by default, while callers doing mid-edit replacement can request a clamped preserved cursor explicitly.

#### Changed surface

- historical: Input.setValue(value, { cursor }) option and preserve mode; retired to upstream setValue (end placement + undo step)

#### Dependency map

**Vendor internal**
- Input value, cursor clamp, search filter, and render cursor marker share setValue semantics.
- Audit note: X041 calls this through SearchablePicker filter synchronization.

**Inheritance / structural**
- SettingsList owns Input children and forwards focus; the Host SearchablePicker owns its search Input.
- Audit note: Wrapper behavior depends on the child's cursor placement.

**Host**
- SearchablePicker initialQuery/setFilter
- src/tui/panels/history-panel.ts history query
- src/tui/panels/task-panel.ts task query
- src/tui/interaction/question.ts question draft/prefill paths
- Audit note: These callers append or continue typing after prefill; the cited host paths are concrete setValue consumers rather than a generic editor-adjacent bucket.

**Public / extension**
- Input public setValue API and picker/filter adapters.
- Audit note: The option is part of the component contract.

**Behavioral coupling**
- setValue('foo') then typing appends by default
- preserve explicitly retains a clamped mid-edit cursor
- filter query synchronization keeps the cursor at the end
- Audit note: Upstream/kimi clamp-at-zero behavior is not equivalent for prefills.

#### Guarding tests

- packages/pi-tui/test/input.test.ts: setValue default-end cursor behavior; #12727 shifted modifyOtherKeys/Kitty input and Shift+Backspace/Shift+Delete cases
- packages/pi-tui/test/tui-render.test.ts: focused/unfocused fake-cursor cases use Ctrl+A after upstream end-placement setValue

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/input.ts
- packages/tui/src/components/select-list.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.12.0 commits 35b9817da6 and 1baa42441c make Input.setValue place the cursor at the end, clear lastAction and push an undo step when the value changes. The fork adopts upstream setValue verbatim and deletes its unexported { cursor: "preserve" } option; no local setValue behavior remains.

#### Retirement conditions

- Provide an upstream setValue cursor contract with end-by-default prefills and explicit preserve semantics, then run Input, SearchablePicker, question, and history tests.

#### Replacement mapping

- Input.setValue default end cursor and { cursor: "preserve" } option -> U1 v1.12.0 Input.setValue API (owner/api: packages/pi-tui/src/components/input.ts setValue end placement + undo step; state: lastAction reset; test: packages/pi-tui/test/input.test.ts default-end cursor test and packages/pi-tui/test/tui-render.test.ts Ctrl+A fake-cursor cases)

#### Retirement evidence

- U1 src/components/input.ts:70-76,240-243 supplies the complete setValue(value) contract; the local InputSetValueOptions interface and { cursor: "preserve" } branch were deleted as zero-production-caller code.
- Deletion/build/test evidence: pnpm --dir packages/pi-tui typecheck, pnpm --dir packages/pi-tui test (1681 tests, 0 failures) and pnpm --dir packages/pi-tui build passed after the retirement.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: SUPERSEDED at v1.12.0: upstream absorbed end-of-value cursor placement and added undo-step/lastAction semantics; the local preserve option had no production or public-export caller and was removed. X053 getRenderedStartColumn/setCursor and X048 click mapping remain separate records.

### X041 — SelectList canonical filter query

- Status: `MOVED_TO_HOST`
- Category: `HARD_HOST_API`, `PUBLIC_COMPONENT_CONTRACT`
- Risk: `HIGH`
- Files: `src/components/select-list.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

filterQuery is the single source of truth for the rendered search box, getFilter, setFilter, setItems, and category switches. This prevents programmatic filters from disappearing on the next keypress.

#### Changed surface

- filterQuery canonical state
- setFilter synchronizes the search Input and applies the filter
- getFilter and setItems read the same canonical query

#### Dependency map

**Vendor internal**
- SearchablePicker search Input, filter application, item replacement, selection, and category rebuild share filterQuery.
- Audit note: The source-of-truth rule prevents mirrored search state.

**Inheritance / structural**
- MarqueeFilterAdapter wraps SearchablePicker and reads getFilter through the public shape; it does not call setFilter.
- Audit note: The host PickerHandle getFilter/setFilter closures are separate structural adapters; no subclass override was found.

**Host**
- src/tui-app.ts categorized picker query handoff and category cycle
- src/tui/commands/sessions.ts session prefill and row enrichment
- src/tui-app.ts PickerHandle getFilter/setFilter closures and src/tui/pickers/picker-adapters.ts MarqueeFilterAdapter getFilter read
- Audit note: Host calls both programmatic and typed filter paths through distinct adapters; the categorized lifecycle consumes initialQuery once and category navigation preserves the live query (an empty query stays empty).

**Public / extension**
- SearchablePicker.getFilter/setFilter are Host component methods; the restored vendored SelectList keeps only the upstream setFilter.
- Audit note: AdvancedSelectOptions does not expose these methods; the host PickerHandle adapter lives in src/tui-app.ts, so its public-host status is kept distinct from the package component contract.

**Behavioral coupling**
- programmatic filter is visible in the search box
- next key refines rather than resets the programmatic query
- setItems preserves the live query
- initialQuery is consumed only when the categorized picker lifecycle is created; a cleared (empty) query is a valid live state and never falls back to the initial value
- getFilter is truthful with search disabled
- Audit note: X040 cursor placement is part of the visible continuation behavior. Typed input, programmatic setFilter, setItems refreshes, category cycle, setCategory, and external-search handoff all preserve the one live canonical query, including the empty-string state.

#### Guarding tests

- test/tui/searchable-picker.vitest.ts: canonical filter state
- test/app/session-picker-loading.vitest.ts and picker category/filter integration
- test/session-categories.test.ts: initialQuery consumed-once, programmatic cross-category carry, and typed/cleared lifecycle regressions

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/select-list.ts
- packages/tui/src/components/input.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has no searchable SelectList or canonical filter state. The local query behavior is not present to absorb.

#### Retirement conditions

- Retire only together with X001/X002 after a replacement has one query source of truth across typed, programmatic, setItems, category, and advanced ui.select paths.

#### Replacement mapping

- SelectList canonical filterQuery/getFilter/setFilter -> SearchablePicker canonical query state -> test/tui/searchable-picker.vitest.ts
- categorized picker query lifecycle -> TuiApp live `query` -> initialQuery consumed once at lifecycle creation -> test/session-categories.test.ts regressions
- categorized/session-search query carry -> TuiApp categorized picker initialQuery handoff -> SearchablePicker canonical query -> test/session-categories.test.ts and test/app/session-picker-content-search.vitest.ts

#### Retirement evidence

- packages/pi-tui/src/components/select-list.ts restored byte-identical to pinned upstream b79e4cc (diff empty)
- test/tui/searchable-picker.vitest.ts green: programmatic/typed/setItems/initialQuery query paths share one canonical state; search-disabled programmatic filter covered
- test/session-categories.test.ts green: initialQuery clears once and never resurrects on Tab; programmatic and typed queries survive category switches; cleared-empty survives
- categorized/session-search integration tests green
- fork typecheck/test/build, surface compat, divergence ledger, strict vendor diff, root build/typecheck/test:bundle green

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Relocated to the Host-owned SearchablePicker/TuiApp picker lifecycle. initialQuery is consumed only at lifecycle initialization; typed, programmatic, setItems, category and external-search paths preserve one live canonical query, including the empty-string state.

### X042 — Focusable propagation on Input-owning lists

- Status: `MOVED_TO_HOST`
- Category: `PUBLIC_COMPONENT_CONTRACT`
- Risk: `HIGH`
- Files: `src/components/settings-list.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

List wrappers own the Input or submenu the user actually types into. Focus state must propagate so the cursor marker and IME candidate positioning follow the focused child.

#### Changed surface

- SettingsList Focusable propagation reaches search Input and conditionally forwards to an open submenu
- row-budget forwarding for nested submenu lists
- SettingsList mouse hit-testing uses the FINAL painted rows (a render-time mouseRows map built after the description shrink AND the tail slice), never a re-derived range from maxVisible — a click hits the row the user actually saw, resolved by item ID with pressed-identity click activation; the search Input is reachable only where the LAST paint put it (the tail slice may drop it off-screen — a click on the row that replaced it must not reach the hidden input); every left press replaces the gesture identity at handler entry (a delegated search press or an inert-row press clears the old latch — a later synthesized click on the same cell must not activate an item that repainted there)
- a live-but-unpainted submenu (opened by a click whose repaint is still queued) is mouse-inert: the painted submenu instance is recorded at render, and handleMouse only forwards to the submenu when it is the PAINTED owner
- the submenu mouse generation gate covers only left-press continuation gestures (drag/release/click): wheel and hover stay live immediately after opening a submenu (by keyboard or main-list click) without a prior left press, wheel/hover never force focus, and a non-left press does not overwrite the left-press generation

#### Dependency map

**Vendor internal**
- SettingsList submenu/search lifecycle shares focus and row-budget state.
- Audit note: The SelectList-side Input focus ownership moved to the Host SearchablePicker; the remaining vendor-owned seam is SettingsList.

**Inheritance / structural**
- SettingsList implements Focusable; SettingsList forwards only when a submenu structurally exposes focused.
- Audit note: The optional Focusable edge remains part of the SettingsList submenu contract. The host ModelPicker forwards focus to its active SearchablePicker search Input.

**Host**
- src/tui-app.ts FocusForwardingFrame and settings overlays
- src/tui/pickers/model-picker.ts ModelPicker forwards focus to its active SearchablePicker
- test/tui/model-picker.vitest.ts CURSOR_MARKER regressions
- Audit note: Host frames rely on the child accepting focus; editor-seat-holder.ts is an editor seat/draft handoff rather than a list-focus wrapper. The /model ModelPicker forwards the active view's focused flag through to its SearchablePicker search Input.

**Public / extension**
- Focusable component interface and row-budget-aware submenu public shape.
- Audit note: The public wrapper contract is used by host and extensions, but optional structural focus must be made explicit by each submenu owner.

**Behavioral coupling**
- focused top-level SettingsList emits cursor marker through its actual Input
- IME candidate window follows top-level search focus
- submenu receives focus only when it implements Focusable
- selection/description tail remains within budget
- Audit note: SettingsList nested focus and row-budget behavior remain covered by fork tests; ModelPicker's search focus is independently covered in host tests.

#### Guarding tests

- test/tui/preset-picker.vitest.ts: RowBudgetAware type consumed from Host src/tui/components/frame.ts
- test/tui/model-picker.vitest.ts: ModelPicker keeps the active search Input focused and restores physical focus after an approval covers it
- packages/pi-tui/test/settings-list.test.ts: restored upstream SettingsList search and page-key behavior

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/select-list.ts
- packages/tui/src/components/settings-list.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream lists do not implement the local focus propagation and nested row-budget forwarding contract.

#### Retirement conditions

- RowBudgetAware and every Host consumer use the Host-owned interface in src/tui/components/frame.ts.
- SettingsList is restored to the pinned upstream component; no Host call site depends on the retired focus/submenu propagation.
- Recheck only if the upstream component gains a Host-consumed focus or submenu contract.

#### Replacement mapping

- RowBudgetAware interface -> Host owner src/tui/components/frame.ts RowBudgetAware API (guarded by test/tui/preset-picker.vitest.ts)
- SettingsList focus/submenu propagation -> retired with zero Host consumers; ModelPicker and PresetPickerPanel own Focusable state directly (guarded by test/tui/model-picker.vitest.ts)

#### Retirement evidence

- Move evidence: RowBudgetAware lives in src/tui/components/frame.ts and Host imports in src/tui-app.ts, src/tui/pickers/model-picker.ts, src/tui/pickers/preset-picker.ts and test/tui/preset-picker.vitest.ts point to the Host owner.
- Restoration evidence: packages/pi-tui/src/components/settings-list.ts matches the pinned v1.5.0 blob f9a26365568127461c47a07a37dcb42c140a3ac5 byte-for-byte (blob b5e4d1b8ce6d4e105c6b52f5e8c4d61779a10c5b), and src/index.ts exports only SettingItem, SettingsList and SettingsListTheme from it.
- Gate evidence: Host model-picker and preset-picker tests, fork typecheck, full fork tests, fork build, gate:pi-surface-compat, gate:pi-divergence-ledger, gate:pi-vendor-diff --strict, root build/typecheck/test:bundle and mise run check pass.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: PR 1 pre-revendor retirement audit: the SettingsList fork hunk was removed, RowBudgetAware moved to the Host frame owner, and the upstream SettingsList blob was restored byte-identically. The old SettingsList tests and Host openSettings wrapper were retired.

### X043 — Deferred viewport input listener registration

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `CRITICAL`
- Files: `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Fullscreen host routing must register before the viewport listener so raw captures and host policy see every chunk before built-in scrolling consumes it.

#### Changed surface

- deferViewportListener constructor option
- idempotent installViewportListener method
- host router-first registration order

#### Dependency map

**Vendor internal**
- TuiAltScreen constructor, viewport listener, input dispatch order, and host listener installation share registration timing.
- Audit note: Listener order is a lifecycle/resource contract.

**Inheritance / structural**
- TuiAltScreen inherits TuiBase listener dispatch where registration order determines consumption.
- Audit note: No post-construction wrapper can reorder an already-registered listener.

**Host**
- src/tui-app.ts fullscreen setFullscreen installs routeInput then viewport listener
- unstable raw capture stage and host pre-input policy
- Audit note: The host explicitly opts into deferred registration.

**Public / extension**
- Unstable raw capture contract observes arbitrary fullscreen chunks before viewport consumption.
- Audit note: The low-level tier still depends on the screen routing seam.

**Behavioral coupling**
- router/preHost sees wheel, mouse, and semantic scroll before viewport
- default constructor path preserves upstream order
- install is idempotent
- X028 pre-input still runs inside the viewport
- Audit note: Constructor-first registration changes who consumes input without changing types.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: default/deferred listener registration and idempotent install
- test/extension/unstable-interactive.vitest.ts and test/extension/unstable-input.vitest.ts: host raw capture behavior
- test/extension/input-router.vitest.ts and test/app/home-end-keys.vitest.ts: host routing
- Missing exhaustive raw rewrite, wheel/mouse, and semantic-scroll ordering matrix

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream always registers the viewport listener in the constructor, making it run before later host/raw listeners; no listener phase/priority contract replaces the local option.

#### Retirement conditions

- Upstream must expose listener phase/priority ordering that guarantees protocol -> host/raw -> viewport -> component semantics.
- Run registration-order, raw-capture, wheel/mouse, and fullscreen routing tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: KEEP HARD. Registration order itself is the input-routing contract; no cleanup was attempted.

### X044 — Protected autocomplete seam

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host TuiEditor subclass needs to drive explicit/context-gated completion, stale-dropdown cancellation, and context-specific SelectList layout through supported protected seams rather than unsafe casts to private methods or private autocomplete state.

#### Changed surface

- requestAutocomplete visibility private -> protected
- cancelAutocomplete visibility private -> protected
- getAutocompleteSelectListLayout protected layout decision hook

#### Dependency map

**Vendor internal**
- Editor completion state, request/cancel methods, provider callbacks, dropdown lifecycle, and SelectList construction are coupled.
- Audit note: Visibility and the layout decision hook are the only local code changes; behavior remains vendor-owned.

**Inheritance / structural**
- src/tui/interaction/tui-editor.ts subclass calls requestAutocomplete/cancelAutocomplete/getAutocompleteSelectListLayout through protected access.
- Audit note: This is the explicit structural audit target.

**Host**
- src/tui/interaction/tui-editor.ts explicit/context-gated completion and file-completion layout selection
- host active-screen repaint route for SelectedMarquee timer callbacks
- Audit note: The host no longer depends on private implementation casts or private autocomplete state.

**Public / extension**
- Host editor adapter and subclass compatibility surface.
- Audit note: Protected is intentionally not a root public method for unrelated consumers.

**Behavioral coupling**
- explicit completion uses the same request state
- stale dropdown cancellation stays synchronized with Editor input
- default slash-command layout remains unchanged
- file contexts use a single full-path layout with selected-row marquee while other autocomplete contexts keep their existing layout
- upstream signature changes fail at typecheck instead of silently at runtime
- Audit note: A public wrapper, private-state adapter, or inline host layout decision would change the supported structural contract.

#### Guarding tests

- packages/pi-tui/test/protected-autocomplete-compile.ts: compile-only host subclass contract
- packages/pi-tui/test/editor.test.ts: no-provider protected seam
- test/integration/advanced-editor.vitest.ts and editor autocomplete integration
- test/tui/autocomplete-marquee-active-screen.vitest.ts: file marquee context and active-screen timer routing

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The pinned baseline and audited upstream reference keep requestAutocomplete and cancelAutocomplete private. Neither upstream version exposes getAutocompleteSelectListLayout; the slash layout decision remains inline in createAutocompleteList, so the host needs an additive protected layout hook alongside the visibility divergence.

#### Retirement conditions

- Upstream must expose protected or equivalent subclass-safe completion request/cancel lifecycle and context-specific layout decision seams with compatible semantics.
- Run subclass typecheck, stale-dropdown/autocomplete, and layout-hook tests before changing visibility or retiring this record.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the subclass edge and kept the request/cancel and layout seams; audited upstream reference has private request/cancel methods and no layout hook (inline slash layout), so it is not semantically equivalent.

### X045 — Editor expanded-cursor mapping getExpandedCursor

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `CRITICAL`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Expanded draft handoffs need the cursor in getExpandedText coordinates. Every paste marker before the raw cursor expands the offset, and a cursor inside an atomic marker snaps to the expanded content end.

#### Changed surface

- getExpandedCursor public method
- single-pass marker tokenizer shared with getExpandedText
- raw-coordinate cursor mapping and inside-marker snap

#### Dependency map

**Vendor internal**
- Editor paste registry, marker tokenizer, expanded text, and cursor state share raw marker coordinates.
- Audit note: Text and cursor must use one tokenizer to avoid expansion drift.

**Inheritance / structural**
- HostEditorAdapter/SeatEditor optional getExpandedCursor capability reads the public method.
- Audit note: No private cast path is used.

**Host**
- src/tui/interaction/editor-seat-holder.ts wireCursorOf and editor seat handoffs
- steer/submit/viewer expanded draft paths
- Audit note: Host transfers text and cursor together across seats.

**Public / extension**
- Host editor adapter optional expanded-cursor capability.
- Audit note: The capability is public at the host adapter boundary.

**Behavioral coupling**
- markers before the cursor add only their content expansion delta
- between-marker positions do not over-count later markers
- inside-marker positions snap to expanded content end
- literal marker text inside pasted content is not rescanned
- Audit note: Type-compatible text-only expansion is not enough for cursor handoff.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: every raw cursor position, marker collision, and bounded snap
- test/extension/editor-seat-non-owning.vitest.ts: expanded draft/cursor handoff

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has getExpandedText but no cursor-pair mapping; its multi-round marker replacement would also rescan marker-like content.

#### Retirement conditions

- Provide an upstream text/cursor pair API with one-pass marker expansion and the same raw-coordinate/snap rules.
- Run marker collision, every-position mapping, and all host seat handoff tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Rechecked the round-2 robustness fixes; kept active and separate from X023 text staging.

### X046 — Cell-size replies consumed before input listeners

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `CRITICAL`
- Files: `src/tui.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Terminal cell-size replies must update image geometry even when a modal or raw capture consumes every ordinary input chunk. Protocol replies are filtered before host listeners.

#### Changed surface

- CSI 6;H;W t cell-size response classification before listener dispatch

#### Dependency map

**Vendor internal**
- TuiBase terminal response classifiers and input listener loop share protocol precedence.
- Audit note: Cell-size, OSC 11, and color-scheme replies have an ordering contract.

**Inheritance / structural**
- TuiMainScreen and TuiAltScreen inherit TuiBase protocol handling.
- Audit note: Both regular and fullscreen surfaces need the same reply precedence.

**Host**
- src/terminal-image.ts and fullscreen image rendering consume cell dimensions
- questions, approvals, and unstable raw captures can consume ordinary chunks
- Audit note: The host modal/capture layers make listener ordering observable.

**Public / extension**
- Unstable raw input capture contract must not swallow terminal negotiation replies.
- Audit note: The low-level surface still cannot own protocol replies.

**Behavioral coupling**
- cell dimensions update despite consume-everything listener
- protocol reply never reaches ordinary host handlers
- image coordinate math stays current under modal/raw capture
- Audit note: Moving the classifier after listeners creates a silent stale-geometry failure.

#### Guarding tests

- packages/pi-tui/test/tui-cell-size-input.test.ts: reply before consume-everything listener
- test/extension/unstable-input.vitest.ts and test/extension/unstable-interactive.vitest.ts: host raw-capture integration
- Missing dedicated modal-plus-raw-capture cell-size regression; fullscreen image rendering is covered separately but does not assert protocol ordering

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream consumes the cell-size response after input listeners; a listener that consumes every chunk can swallow it.

#### Retirement conditions

- Upstream must guarantee all terminal-owned protocol replies precede host/raw listener consumption, or expose an equivalent protocol-priority stage.
- Run cell-size, modal, raw-capture, and fullscreen image tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: KEEP HARD. Reply ordering is terminal protocol ownership, not a host import detail.

### X047 — Anchored Kitty repeat/release classification

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/keys.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Generic Terminal.start input callbacks may deliver arbitrary multi-character chunks. Repeat/release filtering must recognize only complete Kitty protocol sequences so ordinary batched text containing suffixes such as :2u or :3~ is not swallowed before it reaches the focused component.

#### Changed surface

- anchored complete-sequence Kitty event classifier
- isKeyRepeat exact repeat detection
- isKeyRelease exact release detection

#### Dependency map

**Vendor internal**
- keys.ts protocol parsing and TuiBase input filtering call the exported repeat/release helpers before focused-component dispatch.
- Audit note: The helper is a package-owned protocol boundary shared by both direct consumers and inherited TUI surfaces.

**Inheritance / structural**
- TuiBase, TuiMainScreen, and TuiAltScreen use the same pre-listener filtering path.
- Audit note: A root-only replay cannot safely replace the inherited filter without duplicating or reordering input ownership.

**Host**
- src/tui/interaction/input-router.ts and src/tui-app.ts depend on repeat/release artifacts being inert
- VirtualTerminal and generic Terminal injections can forward arbitrary data chunks
- Audit note: Production StdinBuffer splits ordinary stdin text, but the public Terminal callback contract and injected terminals do not promise one logical event per callback.

**Public / extension**
- Terminal.start(onInput) accepts arbitrary string chunks
- exported isKeyRepeat/isKeyRelease helpers are consumed at the package boundary
- Audit note: The fix protects custom terminal integrations and test/injected transports, not just the production stdin adapter.

**Behavioral coupling**
- complete Kitty repeat/release sequences remain inert
- ordinary text containing :2u, :3u, :2A, or :3~ remains editable
- bracketed paste payloads and incomplete sequences are not protocol artifacts
- Audit note: Substring matching creates data loss for valid batched input; anchoring preserves protocol filtering without a root-side replay path.

#### Guarding tests

- packages/pi-tui/test/keys.test.ts: complete Kitty forms, lookalike text, bracketed paste, and partial sequences
- test/domain/terminal-focus.vitest.ts: injected batched text with Kitty-like suffixes reaches the editor and user-activity seam

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/keys.ts
- packages/tui/src/tui.ts
- packages/tui/src/terminal.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The pinned upstream helpers use broad substring checks, while the local classifier requires a complete Kitty CSI sequence. The generic Terminal callback contract permits batching, and TuiBase independently filters after root listeners, so a consumer-side replay is not equivalent.

#### Retirement conditions

- Upstream must provide exact complete-sequence repeat/release classification or a protocol-priority input stage that covers arbitrary Terminal callback chunks and inherited TuiBase consumers.
- Run the lookalike-text, bracketed-paste, partial-sequence, and root injected-terminal regressions before removing the fork fix.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: KEEP HARD. The supported generic Terminal boundary accepts arbitrary chunks; root replay would duplicate inherited input ownership.

### X048 — Input mouse click positioning under custom prompts

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/components/input.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Input supports arbitrary prompts (new Input({ prompt: ... })) and renders them with visibleWidth (width - visibleWidth(this.prompt)), but handleMouse offsets the click column by a hardcoded 2 (the default "> " prompt width). Custom prompts therefore misplace the cursor: a wider prompt shifts the cursor right, an empty prompt shifts it left, and CJK prompts break because string length != visible width.

#### Changed surface

- Input.handleMouse click column is offset by visibleWidth(this.prompt) instead of a fixed 2 columns

#### Dependency map

**Vendor internal**
- Input.render lays out the value at width - visibleWidth(this.prompt); handleMouse now uses the same visibleWidth offset.
- Audit note: Single-line arithmetic fix inside Input; no other component reads the click column.

**Inheritance / structural**
- Input does not override or extend another component's mouse handling.
- Audit note: No override/super edge affected.

**Host**
- Host editor seat and search inputs use Input with default and custom prompts; click-to-position now matches the rendered prompt width.
- Audit note: Host behavior improves for custom prompts; the default prompt (width 2) is unchanged.

**Public / extension**
- Input is a public component; custom prompt + mouse click positioning is part of its public contract.
- Audit note: No extension API change; behavioral fix only.

**Behavioral coupling**
- click column = event.x - visibleWidth(prompt), clamped at 0
- default prompt "> " (width 2) keeps the previous behavior
- empty, wide, and CJK prompts position the cursor at the clicked value column
- Audit note: Regression tests cover empty, wide, CJK, and default prompts.

#### Guarding tests

- packages/pi-tui/test/input.test.ts: X048 mouse click positioning — empty prompt, wide prompt (">>> "), CJK prompt (visible width != string length), and default prompt (width 2) click-to-cursor regressions

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/input.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The pinned v1.1.0 baseline (abe508e1) hardcodes event.x - 2 in Input.handleMouse, so custom prompts misplace the cursor; the fork offsets by visibleWidth(this.prompt).

#### Retirement conditions

- Retire only when upstream Input.handleMouse offsets the click column by the prompt's visible width (or otherwise positions the cursor correctly for arbitrary prompts), then run the empty/wide/CJK/default prompt click-position tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the pinned v1.1.0 baseline still uses event.x - 2; the fork fix is a one-line arithmetic change with click-position regressions.

### X049 — Fullscreen transcript-search query Input mouse forwarding (retired)

- Status: `REMOVED_UNUSED`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/alt-screen-search.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Retired by product decision (post-PR272 DIV retirement plan, PR A). The former patch added component-level handleMouse forwarding (with the last-painted lastInputWidth) so a press on AltScreenSearchComponent private query Input positioned that Input cursor. The forwarding, its field and its render assignment were deleted, and packages/pi-tui/src/alt-screen-search.ts is upstream v1.1.0 verbatim again. No surviving surface consumed it: the host transcript search is TranscriptSearchComponent with its own query-row mouse parity, and the host consumes tui.altScreen.search in onBeforeViewportInput before the fork built-in fullscreen search can open.

#### Changed surface

- retired: AltScreenSearchComponent.handleMouse forwarding of press events on the query-content row to its private Input
- retired: the lastInputWidth render cache that backed that hit test

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: No other vendor component referenced the removed handleMouse or lastInputWidth; TuiAltScreen keyboard and navigation-button handling (X028) is untouched.

**Inheritance / structural**
- None found (audited).
- Audit note: The removed handler was a Component-level override on AltScreenSearchComponent; no super/override edge or fan-out depended on it.

**Host**
- None found (audited).
- Audit note: The host mounts its own TranscriptSearchComponent (src/tui/interaction/transcript-search.ts, unchanged) and suppresses the fork native search key, so no host path consumed the removed forwarding.

**Public / extension**
- None found (audited).
- Audit note: AltScreenSearchComponent is not part of the public extension surface; the removed behavior was vendor-internal, so no public contract loses a published guarantee.

**Behavioral coupling**
- None found (audited).
- Audit note: Deliberate product tradeoff: a click on the fork built-in fullscreen search query row no longer positions the cursor (upstream behavior). The Host search box keeps its own query-row click-to-position behavior.

#### Guarding tests

- retired: the three X049 cases in packages/pi-tui/test/tui-alt-screen.test.ts were deleted (query-cursor press, inert result-count/borders, fullscreen click-to-position); the remaining native search cases stay upstream-owned
- surviving coverage (host search routing): test/tui/transcript-search-interaction.vitest.ts asserts that the Host shortcut opens the Host box, that the fork native search is never painted, and that a remapped Host action keeps the old defaults suppressed
- surviving coverage (host query-row mouse parity): test/tui/transcript-search.vitest.ts plus the in-box click cases in test/tui/transcript-search-interaction.vitest.ts

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/alt-screen-search.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: packages/pi-tui/src/alt-screen-search.ts matches the pinned v1.1.0 blob byte-for-byte: AltScreenSearchComponent renders the query Input but has no component-level mouse forwarding. No local delta remains.

#### Retirement conditions

- Product decision: the fork built-in fullscreen search stays upstream-owned; do not re-add query-row mouse forwarding or a substitute API.
- The Host transcript search keeps its own query-row click-to-position contract in TranscriptSearchComponent.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Deletion evidence: the handleMouse override, the lastInputWidth field and its render assignment are removed and have no live source or test reference.
- Source evidence: packages/pi-tui/src/alt-screen-search.ts matches the pinned v1.1.0 blob (diff empty) and the three X049 test cases are gone.
- Gate evidence: fork typecheck, the targeted fork tests, gate:pi-vendor-diff --strict, gate:pi-divergence-ledger and the host transcript-search suites pass with this record retired.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Retirement audit for the post-PR272 DIV retirement plan PR A. The relocationAudit NOT_MOVABLE and UPSTREAM_LEVER decisions naming this ID predate the retirement and are kept as historical audit records.

### X050 — Editor mouse click parity: wrapped-segment cursor placement and slash-completion submit

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Two upstream Editor mouse-path bugs: (1) handleMouse forces targetIndex = lastGraphemeIndex when a click lands at/after the end of a NON-last wrapped visual segment, placing the cursor one grapheme BEFORE the segment end instead of at the end; (2) the autocomplete list's onSelect (the mouse click path) applies a slash-prefix completion but does not submit, while the keyboard Enter path explicitly falls through to submit for slash prefixes — a click on a /command suggestion must behave like Enter. The fork fixes both: the natural end-of-segment position (chunk.length, matching the Input clamp-to-end behavior) and the slash submit fall-through. The slash-completion mouse click mirrors the keyboard Enter path INCLUDING the disableSubmit guard: a mouse click on a `/command` suggestion must not bypass the public 'submission disabled' contract.

#### Changed surface

- Editor.handleMouse click-to-cursor on a wrapped non-last visual segment: clicking at/after the segment text places the cursor at the segment end, not one grapheme before it
- Editor autocomplete onSelect (mouse click): a slash command-name completion applies, cancels the autocomplete and submits (submitValue), narrowed to U1 #12312 isInSlashCommandNameContext(completionTextBeforeCursor()) so /path and argument menus insert without submitting
- the slash-command-name mouse click honors disableSubmit before submitting and preserves the renderedAutocompleteList painted-list fence
- the autocomplete mouse dispatch is fenced to the PAINTED list instance (renderedAutocompleteList) and the press-time list instance — an async suggestion swap that has not repainted cannot receive a click aimed at the old screen (no unpainted slash submit)

#### Dependency map

**Vendor internal**
- Editor.handleMouse builds the visual line map and maps the click column to a grapheme index; the fork removed the upstream decrement that shifted the end-of-segment hit one grapheme back.
- Editor.createAutocompleteList onSelect now mirrors the keyboard Enter path for slash prefixes (apply → cancel → submitValue).
- Audit note: Two single-branch fixes inside Editor; no other component reads the wrapped-segment cursor mapping or the autocomplete onSelect.

**Inheritance / structural**
- Editor does not override another component's mouse handling; the host TuiEditor extends Editor and inherits the fixed mapping.
- Audit note: No override/super edge affected.

**Host**
- The host editor seat uses Editor; wrapped-line click-to-position now lands at the segment end.
- Audit note: Host behavior improves for wrapped lines; the last-segment clamp-to-end behavior is unchanged.

**Public / extension**
- Editor is a public component; wrapped-segment click cursor placement is part of its public contract.
- Audit note: No extension API change; behavioral fix only.

**Behavioral coupling**
- click at/after the end of a non-last wrapped segment places the cursor at the segment end
- click past the last segment still clamps to the line end
- clicking a slash-prefix autocomplete suggestion submits the completed command and clears the editor
- Audit note: Regression tests cover the wrapped non-last segment, the last-segment clamp, and the slash-completion click submit.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: X050 — clicking past the text of a wrapped non-last segment lands at the segment end, clicking past the last segment clamps to the line end, and clicking a slash command-name autocomplete suggestion submits the completed command (like keyboard Enter)
- packages/pi-tui/test/editor.test.ts: disableSubmit=true blocks the mouse slash-completion submit and cancels the autocomplete
- packages/pi-tui/test/editor.test.ts: clicking a non-command-name /path completion inserts without submitting (#12312 × X050)
- packages/pi-tui/test/editor.test.ts: unpainted list replacement cannot receive a click; press A → repaint B → release must not activate B
- packages/pi-tui/test/editor.test.ts: a keyboard document mutation cancels the pending autocomplete press — a stale /help release must not submit the newly changed draft (/he → /hex)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.12.0 fixes wrapped non-last segment click placement but its mouse onSelect only inserts without submitting; upstream #12312 narrows keyboard submit to isInSlashCommandNameContext. The fork keeps mouse submit parity for slash command-name completions only (never /path or argument menus), honors disableSubmit, and keeps the wrapped-segment cursor fix.

#### Retirement conditions

- Retire only when upstream Editor.handleMouse places the wrapped non-last segment cursor at the segment end AND upstream mouse autocomplete onSelect submits slash command-name completions like keyboard Enter, then run the wrapped-segment, last-segment, slash-completion and /path-negative click tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Re-audited at v1.12.0: adopted upstream #12312 isInSlashCommandNameContext narrowing on mouse onSelect so only slash command-name completions submit; /path and argument menus insert without submitting under disableSubmit and painted-list fences. Existing wrapped-segment cursor fix remains active.

### X051 — Container/Box overlay-root focus and input forwarding

- Status: `ACTIVE`
- Category: `PUBLIC_COMPONENT_CONTRACT`
- Risk: `MEDIUM`
- Files: `src/tui.ts`, `src/components/box.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

showOverlay accepts any Component as the overlay root, and the overlay focus state tracks the mounted root (dispatchMouseToOverlay rewrites the focusTarget to the root). A plain Container or Box root containing an interactive child (e.g. an Input) therefore never forwarded the focused flag or keyboard input to that child: the child received the mouse press but stayed focused=false (no IME cursor) and never received keys. The fork tracks the child the mouse press focused and forwards focus/input to THAT child only — never broadcasting to all children (a multi-Input root must not show every cursor or consume every key). The focus promotion to the container root is excluded for the TUI root itself (TuiBase extends Container), so a TUI-root mouse dispatch never steals the focus target from the clicked child.

#### Changed surface

- Container and Box implement Focusable: the focused flag forwards to the child the last mouse press focused (tracked in handleMouse), and handleInput forwards to that child only
- focus promotion to the container root applies to plain Container/Box overlay roots only, never to the TUI root (TuiBase extends Container)
- focusedChild is cleared on removeChild/clear/dispose so a detached child never keeps receiving keyboard input
- Container and Box forward the focused child's wantsKeyRelease (the TUI filters Kitty key releases by the focused component's wantsKeyRelease, so a Container/Box focus owner without forwarding drops releases aimed at the child)
- the focused child is live-child fenced: a direct `children` replacement invalidates the old forwarding target at the NEXT PAINT (render is the liveness observation point, not the next keyboard event) — keyboard input / focused / wantsKeyRelease never reach a detached child, re-mounting the old child later can never resurrect the stale identity, the detached child's focused flag is cleared (IME/hardware-cursor state does not survive a detach), and replacement never silently transfers focus to the new child (a fresh mouse press names the new focus owner)
- switching the focused child by a mouse press that requests focus blurs the PREVIOUS focused child before installing the new one (Container and Box), so TuiBase's blur of the container root cannot leave the old child focused with a second CURSOR_MARKER

#### Dependency map

**Vendor internal**
- Container.handleMouse and Box.handleMouse record the child whose dispatch result requested focus; the focused getter/setter and handleInput forward to that child only.
- TuiBase extends Container; the focus-promotion guard excludes TuiBase instances so the TUI root never becomes the focus target of its own children's mouse presses.
- Audit note: Two container classes share the same focusedChild pattern; the TUI-root exclusion is required because TuiBase inherits Container.

**Inheritance / structural**
- Container and Box are base container classes; subclasses (ScrollView, Stack, HStack/VStack) inherit the new Focusable surface and input forwarding.
- TuiBase extends Container; the instanceof TuiBase guard in Container.handleMouse keeps the TUI root's focus behavior unchanged.
- Audit note: The Focusable addition is additive; existing subclasses that override handleInput/handleMouse keep their behavior.

**Host**
- The Host wraps interactive overlays in FocusForwardingFrame, which already forwards focus/input; the Container/Box forwarding covers the public showOverlay(component) contract for direct roots.
- Audit note: Host behavior is unchanged (FocusForwardingFrame remains the primary path); the public contract now works for plain Container/Box roots too.

**Public / extension**
- Extensions may call showOverlay with any Component; a plain Container/Box root with an interactive child now receives focus and keyboard input.
- Audit note: No extension API change; the existing public showOverlay contract is completed.

**Behavioral coupling**
- a mouse press on an Input inside a plain Container/Box overlay root forwards focused=true and keyboard input to that Input
- in a multi-child root only the CLICKED child receives focus and keys (no fan-out)
- removing/clearing/disposing the focused child clears the forwarding reference
- the TUI root (TuiBase) never promotes its own children's focus to itself
- replacing `children` directly (the public structural mutation contract) drops the old focused child at the next paint: keyboard input / focused / wantsKeyRelease never reach it, the replacement does not implicitly inherit focus, re-mounting the old child later does not resurrect the stale identity, the detached child's focused flag is cleared, and a fresh press re-establishes the focus owner; removeChild/clear/dispose also clear the detached child's focused flag (a removed Input re-mounted elsewhere must not keep CURSOR_MARKER)
- Audit note: Regression tests cover the single-child root, the multi-child no-fan-out case, the removal lifecycle, and the TUI-root focus identity.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: X051 — an Input inside a plain Container overlay root receives the focused flag and keyboard input; in a multi-child Container root only the clicked child receives focus and keys; an Input inside a plain Box overlay root receives focus and keyboard input; the TUI root keeps the clicked component as the focus target
- packages/pi-tui/test/tui-alt-screen.test.ts: a wantsKeyRelease child receives Kitty key releases through a Container overlay root and through a Box overlay root
- packages/pi-tui/test/tui-alt-screen.test.ts: direct `children` replacement in a Container and in a Box drops the old focused child (no keyboard input to the detached child, no implicit focus transfer, a fresh press re-establishes the owner); a detached focused child's wantsKeyRelease does not leak
- packages/pi-tui/test/tui-alt-screen.test.ts: A→B→A direct `children` replacement in a Container and in a Box does not resurrect the stale focus owner (keyboard input after re-mounting the old child reaches nothing; the detached child's focused flag is cleared; a fresh press re-establishes the owner)
- packages/pi-tui/test/tui-alt-screen.test.ts: removeChild/clear/dispose in a Container and removeChild/clear in a Box clear the detached focused child's focused flag (a re-mounted Input must not keep the IME/hardware-cursor state)
- packages/pi-tui/test/tui-alt-screen.test.ts: X051 — clicking a second Input in a multi-Input Container/Box clears the previous child's focused flag and leaves exactly one CURSOR_MARKER in the frame

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui.ts
- packages/tui/src/components/box.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream Container and Box are not Focusable and do not forward input; the fork adds focusedChild tracking so a plain overlay root reaches its interactive child, with the TUI root excluded from focus promotion.

#### Retirement conditions

- Retire only when upstream Container/Box forward focus and input to the child the mouse press focused (or the overlay focus model changes so the root no longer needs to forward), then run the single-child, multi-child no-fan-out, removal lifecycle, and TUI-root focus identity tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed upstream Container and Box lack focus/input forwarding; the fork tracks the mouse-focused child and forwards to it only, excluding the TUI root (TuiBase extends Container). 2026-12-25 batch 09: closed the multi-child click-switch double-cursor state by clearing the previously focused child before installing the new one.

### X052 — SelectList last-painted mouse identity

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/components/select-list.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

SelectList mouse hit-testing derived the pressed row from the LIVE selectedIndex/filteredItems (getVisibleRange) and latched a raw array INDEX as the gesture identity. A filter/selection change between paint and press (or between press and release) could therefore transfer a click on item A to whatever item repainted into the same physical row — onSelect can run a command/action, so this is a real activation bug, not a highlight offset. The fork now builds a render-time physical-row → item-identity map from the FINAL painted rows, latches the pressed ITEM identity, and a click may only activate the exact identity that was pressed (every left press replaces the latch at handler entry).

#### Changed surface

- SelectList mouse hit-testing uses the FINAL painted rows (a render-time mouseRows map built in render), never a re-derived range from the live selectedIndex/filteredItems — a press/click hits the row the user actually saw
- the pressed gesture identity is the ITEM (object identity), not an array index; a click may only activate the exact pressed identity (a repaint that moved a different item onto the cell rejects the click)
- every left press replaces the pressed identity at handler entry, BEFORE the empty-filter guard (a press/click on an empty filtered-out screen still clears the old latch — the TUI keeps the old press target when the empty press returns undefined, so a later release on the same cell synthesizes a click that must not match a stale identity)

#### Dependency map

**Vendor internal**
- SelectList.render records physical row → item identity; handleMouse resolves the CURRENT index by the painted item identity (indexOf) and rejects when the painted item is no longer in the live list.
- Audit note: The scroll-indicator row is recorded as inert (undefined) so a click on it never resolves to an item.

**Inheritance / structural**
- SelectList is a leaf component; no subclass overrides handleMouse.
- Audit note: None.

**Host**
- Host SearchablePicker/openPicker wrap SelectList; the host mouse parity already resolves by VALUE/ID identity, and the fork-side fence closes the same-instance filter/selection swap.
- Audit note: Host behavior is unchanged; the fork fence covers the public SelectList contract directly.

**Public / extension**
- SelectList is a public built-in component; setFilter/setSelectedIndex + mouse click are documented capabilities.
- Audit note: No API change; the existing public surface is completed with last-painted identity semantics.

**Behavioral coupling**
- a press on a painted row resolves to the painted item even when the live visible range moved (no repaint)
- press A → filter change + repaint → release on the same cell does NOT activate the item that moved there
- a press on the scroll-indicator row is inert
- every left press replaces the pressed identity (no stale-latch activation), including a press on an empty filtered-out screen (filter empties → press → filter restores → a click without a fresh press must not activate)
- Audit note: Regression tests cover the no-repaint live-range case, the repaint transfer case (unit + real TUI click synthesis), and the existing press/click activation.

#### Guarding tests

- packages/pi-tui/test/select-list.test.ts: a press on a painted row resolves to the painted item even when the live visible range moved without a repaint (setSelectedIndex after render)
- packages/pi-tui/test/select-list.test.ts: press A → setFilter + repaint → release on the same cell does NOT activate the item that moved there
- packages/pi-tui/test/select-list.test.ts: press A → filter empties the list + repaint → press the empty screen → filter restores + repaint → a click without a fresh press must NOT activate A (the empty-state press cleared the old latch)
- packages/pi-tui/test/mouse-components.test.ts: real TUI click synthesis — press row 0, filter change + repaint, release on the same cell: the repainted row must not receive the pressed item's click (mousePressTarget → repaint → same-component synthetic click contract)
- packages/pi-tui/test/mouse-components.test.ts: existing press/click activation on painted rows (render first) and wheel-scroll press/click activation

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/select-list.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream SelectList derives the pressed row from the live visible range and latches an array index; the fork builds a render-time physical-row → item-identity map and latches the pressed item identity, so a filter/selection change can never transfer a click to a different item.

#### Retirement conditions

- Retire only when upstream SelectList hit-tests against last-painted rows with item-identity gesture tracking (or the mouse model changes so the same-instance filter/selection swap cannot transfer a click), then run the no-repaint live-range, repaint-transfer (unit + TUI click synthesis), and inert scroll-indicator tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Re-audited at v1.12.0: upstream SelectList still derives hit rows from the live visible range and latches array indices; the fork last-painted mouseRows/item-identity contract is unchanged. Consumers remain packages/pi-tui/test/select-list.test.ts and mouse-components.test.ts; the real picker host lives in src/tui/pickers/searchable-picker.ts.

### X053 — Input cursor seam for host-painted value displays

- Status: `ACTIVE`
- Category: `PUBLIC_COMPONENT_CONTRACT`
- Risk: `LOW`
- Files: `src/components/input.ts`, `src/index.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A host that paints its own display of an Input's value (e.g. QuestionFlow's masked bullet row) must be able to place the Input's cursor at a grapheme boundary and align its click mapping with the SAME horizontal-scroll viewport the Input renders. The fork exposes the minimal seam: setCursor(index) (UTF-16 index, clamped) and getRenderedStartColumn() (the viewport origin in cells), plus the getGraphemeSegmenter export so the host segments graphemes with the SAME segmenter the Input uses.

#### Changed surface

- Input.setCursor(index) places the cursor at a UTF-16 index (clamped to the value); the caller lands on a grapheme boundary
- Input.getRenderedStartColumn() exposes the horizontal-scroll viewport origin (in cells) so a host-painted display (masked bullets) shows and maps the SAME visible graphemes the Input renders
- getGraphemeSegmenter is exported from the package entry so a host segments graphemes identically to the Input

#### Dependency map

**Vendor internal**
- Input.setCursor writes the private cursor field; getRenderedStartColumn reads the render-time viewport origin.
- Audit note: Both are read/write seams over existing private state; no behavior change.

**Inheritance / structural**
- Input is a leaf component; no subclass overrides the new methods.
- Audit note: None.

**Host**
- QuestionFlow's masked free-text row uses setCursor + getRenderedStartColumn to map a clicked bullet to the real grapheme boundary, aligned with the Input's viewport.
- Audit note: The host paints its own prefix and mask; the Input's prompt is empty so its local column 0 IS the first painted value cell.

**Public / extension**
- Input is a public built-in component; the new methods are additive.
- Audit note: No existing API changes.

**Behavioral coupling**
- setCursor clamps to [0, value.length] and lands on the caller-chosen grapheme boundary
- getRenderedStartColumn reflects the last render's viewport origin
- masked CJK / emoji / combining clicks place the cursor at the exact grapheme boundary (never splitting a ZWJ sequence)
- Audit note: Regression tests cover masked CJK, masked ZWJ emoji, and the viewport-aligned mask window.

#### Guarding tests

- test/tui/question-flow.vitest.ts: masked CJK click places the cursor between graphemes (界a → 界Xa)
- test/tui/question-flow.vitest.ts: masked ZWJ emoji click never splits the grapheme (👨‍💻a → 👨‍💻Xa)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/input.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream Input exposes no cursor setter or viewport-origin getter; the fork adds the minimal host seam for host-painted value displays.

#### Retirement conditions

- Retire only when upstream Input exposes a cursor setter and viewport-origin getter (or the host stops painting its own value displays), then run the masked CJK / ZWJ emoji regressions.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed upstream Input has no cursor setter or viewport-origin getter; the fork exposes the minimal seam for host-painted value displays (QuestionFlow masked rows).

### X054 — Frame-completion boundary and painted-box query for host mouse parity

- Status: `ACTIVE`
- Category: `PUBLIC_COMPONENT_CONTRACT`
- Risk: `LOW`
- Files: `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A host that resolves a same-cell click against the frame the user actually SAW needs a reliable frame-completion boundary and the painted geometry of that frame. The fork's layout pass measures components and commits the scroll viewport state only at the END of a painted frame; a host-side render probe runs during the MEASUREMENT pass and would commit a cross-frame mix (an un-laid-out viewport height, the previous frame's scroll state). The fork exposes the minimal seam: onFramePainted fires after every painted frame (the layout has committed), and getPaintedBox(component) returns the last-painted screen rect of a mounted component — never the internal layout tree.

#### Changed surface

- TuiAltScreenOptions.onFramePainted fires at the END of every painted frame, after the layout pass has committed (the scroll viewport state and every component's painted placement are final)
- TuiAltScreen.getPaintedBox(component) returns the last-painted screen rect {x, y, width, height} of a mounted component, or undefined when the component is not part of the last painted layout

#### Dependency map

**Vendor internal**
- onFramePainted is invoked at the end of doRender after currentLayout is committed; getPaintedBox walks the committed LayoutFrame box tree.
- Audit note: Both are read-only seams over the existing layout state; no behavior change.

**Inheritance / structural**
- TuiAltScreen is a leaf subclass of TuiBase; the new option and method do not alter the class hierarchy.
- Audit note: None.

**Host**
- TuiApp commits its last-painted fullscreen geometry snapshot in onFramePainted (chrome heights via getPaintedBox, scroll state, transcript projection) so the press path of a same-cell click resolves against the frame the user actually saw.
- Audit note: The press path never re-measures live components between paint and press.

**Public / extension**
- TuiAltScreen is a public built-in screen; the new option and method are additive.
- Audit note: No existing API changes.

**Behavioral coupling**
- onFramePainted fires once per painted frame (the search-refresh double layout re-fires it — the LAST pass is the painted one)
- getPaintedBox reflects the last committed frame's layout, never a re-measurement
- a component inside a leaf Container (no layout box of its own) has no painted box
- Audit note: Regression tests cover the callback cadence and the painted-box values.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: fires onFramePainted after each painted frame and exposes the painted box of mounted components (X054)
- test/extension/editor-seat-non-owning.vitest.ts: a click before the seat repaint reaches neither the removed editor nor the not-yet-painted occupant (ghost click)
- test/client/transcript-tool-cards.vitest.ts: fullscreen transcript click: a press cannot transfer to a repainted message (mouse parity)
- test/client/transcript-tool-cards.vitest.ts: fullscreen transcript click: a press on a local card cannot transfer to a repainted local card (per-message identity token; kind+turn is not unique for local shell cards)
- test/client/transcript-tool-cards.vitest.ts: fullscreen transcript click: a resize between press and release cannot act against the stale frame (release-time geometry guard)
- test/client/transcript-tool-cards.vitest.ts: fullscreen transcript click: a resize + repaint between press and release cannot transfer the gesture (press-frame dimensions recorded in the gesture)
- test/tui/focus-anchor.vitest.ts: a press on a Thought cannot transfer across a session switch (per-activity identity token + session-boundary gesture clear; turn numbers are session-local)
- test/tui/todo-surface.vitest.ts: a dock press cannot run the panel action after a keyboard toggle (todo:dock vs todo:panel press identities)
- test/tui/todo-surface.vitest.ts: a dock press cannot toggle the panel across a session switch (the session-boundary gesture clear in clearSessionOverrides; the generic todo identities have no object to tokenize)
- test/client/transcript-tool-cards.vitest.ts: fullscreen transcript click: a click that resolves to no cell consumes the stale latch (the identity-fence invariant is literal before every early return)
- test/tui/todo-surface.vitest.ts: a session switch resets the click-coalescing window (a fresh click in the new session inside the old window opens the previously closed panel)
- test/app/workflow-ui.vitest.ts: a workflow member press cannot transfer to the aggregate View row after a 5→6 switch (per-row semantic hit identity)
- test/domain/transcript-rendering.vitest.ts: a PTC sub-call press cannot transfer after a sibling settle reflow (per-row semantic hit identity)
- test/client/image-collapse.vitest.ts: an attachment press cannot transfer to a sibling after an async image growth (per-row semantic hit identity)
- test/client/image-collapse.vitest.ts: an async image load that settles between frames repaints automatically (the thumbnail's loader-notify clears the cache AND schedules the next frame)
- test/client/image-collapse.vitest.ts: a live out-of-order image close cannot transfer collapse state to the earlier occurrence (stable occurrence rank: open opaque image blocks reserve a rank)
- test/client/image-collapse.vitest.ts: a live out-of-order image close cannot transfer a press to the earlier occurrence (the press fence shares the stable occurrence rank)
- test/client/transcript.vitest.ts: live projection follows first-seen stream order, not numeric index order (canonical BlockAssembler parity)
- test/client/image-collapse.vitest.ts: a later first-seen lower-index image cannot inherit an earlier occurrence's collapse (first-seen occurrence rank)
- test/client/image-collapse.vitest.ts: a later first-seen lower-index image cannot receive a stale press (first-seen occurrence rank)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream TuiAltScreen exposes no frame-completion boundary and no painted-geometry query; the fork adds the minimal host seam for mouse parity.

#### Retirement conditions

- Retire only when upstream exposes a frame-completion boundary and a painted-geometry query (or the host stops resolving clicks against the painted frame), then run the ghost-click and repainted-message regressions.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed the host has no public entry point after the layout pass (a render probe runs during the measurement pass); the fork exposes the narrow frame-completion boundary + painted-box query.

### X055 — Viewport growth must not re-arm follow-end

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`, `LOCAL_UX`
- Risk: `MEDIUM`
- Files: `src/components/scroll-view.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

ScrollView re-arms follow-end whenever a layout clamp lands the scroll on the new maximum, interpreting that as 'the user's position caught up to the bottom'. That holds when the CONTENT shrank (a fold/collapse). It is wrong when the VIEWPORT grew (pinned chrome rows appearing/disappearing, terminal resize): maxScrollTop shrinks without any content change, so a user who had deliberately scrolled away from the tail is silently pulled back to it. The pinned fullscreen queue pane is a concrete trigger: a queued occurrence's create/remove changes the transcript viewport height. The host cannot compensate reliably (the alt screen owns the wheel/keyboard/scrollbar gestures after the host router sees them, and an overlay may consume the wheel), so the rule belongs in the viewport layer. When a content shrink and a viewport growth coincide in one layout pass, the viewport growth wins — the structural screen-capacity change dominates the clamp inference.

#### Changed surface

- ScrollView.updateLayout only re-arms follow-end when the viewport did NOT grow since the previous layout
- when a content shrink and a viewport growth coincide in the SAME layout pass, the viewport growth wins and the historical intent is preserved (a structural screen-capacity change is never read as 'the user caught up to the tail')

#### Dependency map

**Vendor internal**
- ScrollView.updateLayout owns followingEnd/followSuppressedAtEnd; the guard only skips the re-arm branch and never changes the clamp itself.
- Audit note: The first layout (previous viewport 0) is treated as 'not a growth' so the initial follow-end state is preserved.

**Inheritance / structural**
- ScrollView extends Container; no class-hierarchy change.
- Audit note: None.

**Host**
- TuiApp fullscreen transcript: pinned chrome (semantic queue pane, todo, goal, dock, working) changes the ScrollView viewport height; the Focus live-height stabilization cannot absorb a viewport-driven clamp because contentHeight is unchanged.
- Audit note: The host no longer infers scroll intent; the viewport layer owns the rule.

**Public / extension**
- ScrollView is a public built-in component; scrollBy/scrollTo/scrollToEnd and the isFollowingEnd read keep their existing semantics, except that a viewport growth no longer re-arms follow-end.
- Audit note: Additive correctness fix; no API shape change.

**Behavioral coupling**
- A content shrink (fold) still re-arms follow-end when the clamped position reaches the new maximum.
- A viewport growth while not following leaves followingEnd false and keeps the clamped historical position.
- A viewport growth while following keeps following (followingEnd was already true before the layout).
- When a content shrink and a viewport growth coincide in one layout pass, the viewport growth wins: followingEnd stays false and the historical intent is preserved.
- Audit note: Regression tests cover the growth and the shrink.

#### Guarding tests

- packages/pi-tui/test/layout.test.ts: (X055) a viewport growth does not re-arm follow-end after the user left the tail
- packages/pi-tui/test/layout.test.ts: (X055) a content shrink still re-arms follow-end
- packages/pi-tui/test/layout.test.ts: (X055) a simultaneous content shrink and viewport growth preserves the historical intent
- test/app/focus-streaming-jitter.vitest.ts: semantic queue pane removal preserves historical wheel intent across fullscreen viewport growth
- test/app/focus-streaming-jitter.vitest.ts: queue pane removal keeps a same-frame wheel-up off the tail
- test/app/focus-streaming-jitter.vitest.ts: queue pane removal does not undo an explicit same-frame follow-end request
- test/app/focus-streaming-jitter.vitest.ts: a wheel-up on a non-scrolling transcript does not arm the clamp correction

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/scroll-view.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: The pinned baseline's updateLayout re-arms follow-end on any clamp that reaches the maximum; the fork additionally requires that the viewport did not grow.

#### Retirement conditions

- Retire when upstream distinguishes a content-height clamp from a viewport-growth clamp (or stops re-arming follow-end on a clamp), then re-run the viewport-growth and content-shrink regressions.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Checked the pinned v1.1.0 updateLayout (identical re-arm clause), the ScrollView follow/scroll field graph, and the host fullscreen consumer; the guard only suppresses the re-arm branch on viewport growth.

### X056 — Overlay operation and focus-transition supersession seam

- Status: `ACTIVE`
- Category: `PUBLIC_COMPONENT_CONTRACT`
- Risk: `MEDIUM`
- Files: `src/tui.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host temporarily suppresses a set of managed overlays (a Question / Save Location modal, or a fullscreen screen swap) and later restores them. Upstream setHidden(false) and focus() promote the overlay's visual order AND take keyboard focus as side effects, so an internal restore would raise a restored capturing overlay above a nonCapturing HUD that legitimately sat above it, and would fire spurious onFocus/onBlur on an overlay the plugin deliberately blurred. The fork adds the minimal opt-in seam so an internal restore reproduces the pre-suppression stacking and keyboard ownership: `preserveOrder`/`preserveFocus` on setHidden, and `initialFocus: false` on showOverlay for the fullscreen rebind. The same supersession rule applies inside the fork's focus core: Tui.setFocusInternal runs the previous component's onBlur synchronously BEFORE installing the next focus, so an onBlur that re-requests focus (or mounts another overlay) would be overwritten by the outer transition. A monotonic focus revision lets the outer transition detect that a newer one superseded it and leave the newer transaction's state in place. A pending transition must also survive an onBlur that mutates the pending target itself (blur/hide/close) WITHOUT starting a new focus transition: the fork records the released target so the outer transition re-derives instead of installing a released/hidden/removed node.

#### Changed surface

- OverlayOrderPreservingOptions { preserveOrder, preserveFocus } for OverlayHandle.setHidden
- OverlayHandle.focus({ preserveOrder }) takes the keyboard without being promoted
- OverlayOptions.initialFocus: false skips the mount-time auto-focus for an internal rebind
- Tui.setFocusInternal stamps a monotonic focus revision, defers its overlay-focus-restore bookkeeping until it completes, and bails out after the blur/focus callback when a newer transition superseded it
- Tui records the last explicitly released/unmounted focus target (unfocus / hide / setHidden(true)) and a pending transition to it re-derives from the topmost still-visible overlay

#### Dependency map

**Vendor internal**
- setHidden(false, { preserveOrder }) gates the `entry.focusOrder = ++this.focusOrderCounter` promotion inside the showOverlay handle closure.
- setHidden(false, { preserveFocus }) gates the `this.setFocus(component)` call inside the same closure.
- focus({ preserveOrder }) gates the promotion inside the focus closure (focus always takes the keyboard).
- showOverlay(component, { initialFocus: false }) gates the mount-time `this.setFocus(component)` outside the handle closures.
- The focus revision gates setFocusInternal after `focused = false` (onBlur) and after `focused = true` (onFocus); pendingRestore/pendingClear are applied only when this transition is still newest.
- focusIntentSeq/focusIntentTarget gate the pending nextFocus after the previous owner's onBlur: unfocus (even when the target is not yet focused), hide and setHidden(true) invalidate it.
- focusReleaseSeq is a WeakMap keyed per component: hideOverlay, an idempotent setHidden(true) (recorded before the early-return) and an unfocus of a not-yet-focused target all invalidate a pending transition, and multiple releases in one callback are all tracked.
- Audit note: Three additive gates over upstream behavior — focusOrder promotion, show-time focus, and mount-time focus — plus the order gate on focus(); hide() and unfocus() are untouched. The logical z promotion in showPhysical()/focusPhysical() runs BEFORE the fork call, so a nested mount triggered by the synchronous focus/show callback takes a HIGHER z (matching its later physical mount). The focus transition is now supersession-aware as well.

**Inheritance / structural**
- The handle is a closure over OverlayStackEntry; no subclass or structural edge is involved.
- Audit note: None.

**Host**
- src/tui-app.ts showOverlayOnHost() mounts EVERY managed overlay with initialFocus: false; the broker commits the logical graph first and performs the single physical focus transition afterwards, so a plugin onFocus that mounts another overlay cannot observe a partial graph.
- src/tui/interaction/overlay-broker.ts showPhysical()/focusPhysical() pass preserveOrder (and preserveFocus on show) for INTERNAL restores: close-released children, a Question / Save Location settle, an Approval suspension resume, and the fullscreen rebind owner restore.
- src/tui-app.ts rebindOverlayRaw() mounts every fullscreen rebind with initialFocus: false so a capturing entry does not auto-focus during the swap.
- src/tui/panels/approval-dialog.ts creates a non-owning ApprovalSheetFrame in the shared editor seat; ApprovalRuntime projects/releases it through TuiApp's seat arbitration (no managed overlay node, remount or rebind).
- src/tui/interaction/overlay-broker.ts focus() skips its post-focus re-derivation when the node forwarded a caller-supplied unfocus target, so the explicit target is never overridden by the seat fallback.
- Audit note: Explicit user show()/focus() keep the upstream promoting behavior; the host passes the preserve options only from its internal restore / rebind paths.

**Public / extension**
- OverlayHandle is a public type; the new parameter is optional and additive.
- Audit note: Existing callers compile and behave unchanged.

**Behavioral coupling**
- A capturing overlay restored with preserveOrder/preserveFocus keeps its previous focusOrder and does NOT take focus on show; the host focuses exactly ONE owner afterwards.
- A nonCapturing HUD restored with preserveOrder keeps its position above the focused overlay.
- A rebind with initialFocus:false never auto-focuses, so a blurred overlay records no extra onFocus/onBlur across a screen swap.
- Default (no options) setHidden(false)/focus() and showOverlay keep the upstream promoting + auto-focusing behavior.
- An approval is a blocking editor-seat frame, not a managed overlay node: it suspends managed roots through the broker's modal suspension, and a fullscreen swap re-projects the SAME frame (no rebind/dispose). Guarded by the approval frame identity/focus-count and seat-projection regressions.
- Audit note: Guarded by packages/pi-tui/test/overlay-non-capturing.test.ts (the fork seam) plus the broker / advanced-interactive / extension-focus-seat host regressions.

#### Guarding tests

- packages/pi-tui/test/overlay-non-capturing.test.ts: preserveOrder restores a suppressed pair without changing the visual order (X056)
- test/tui/overlay-broker.vitest.ts: reveal is an internal restore that preserves the current order (P2-3)
- test/extension/advanced-interactive.vitest.ts: a question round-trip keeps a nonCapturing HUD visually above the focused overlay
- test/extension/extension-focus-seat.vitest.ts: a Save Location round-trip keeps a nonCapturing HUD visually above the focused overlay
- test/extension/advanced-interactive.vitest.ts: a fullscreen swap restores a retained overlay when the old front owner was not remountable
- test/extension/advanced-interactive.vitest.ts: a fullscreen swap keeps a nonCapturing HUD above an explicitly focused nonCapturing owner
- test/tui/overlay-broker.vitest.ts: a rebind restore focuses the surviving owner without promoting it
- test/extension/advanced-interactive.vitest.ts: closing the focused overlay does not re-activate a blurred sibling
- test/extension/advanced-interactive.vitest.ts: an internal restore never fabricates focus transitions (child close)
- test/extension/advanced-interactive.vitest.ts: an internal restore never fabricates focus transitions (question / save / fullscreen)
- packages/pi-tui/test/overlay-non-capturing.test.ts: initialFocus and preserveFocus suppress the implicit keyboard transitions (X056)
- test/extension/advanced-interactive.vitest.ts: an approval-preserving fullscreen swap re-projects the SAME seat frame and never fabricates focus transitions on the overlay beneath it (focus/blur counts + frame identity)
- test/extension/advanced-interactive.vitest.ts: a plugin onFocus that mounts another overlay cannot double-adopt a child (forest invariant)
- test/tui/overlay-broker.vitest.ts: a nested mount during the mount focus keeps the logical front order
- test/extension/advanced-interactive.vitest.ts: a nested nonCapturing HUD mounted from onFocus keeps the logical front order
- test/integration/advanced-broker.vitest.ts: a component that settles from onFocus never leaks the mounted overlay
- test/extension/advanced-interactive.vitest.ts: an explicit show whose onFocus mounts a nested overlay keeps its focus intent
- test/tui/overlay-broker.vitest.ts: an explicit focus whose show callback mounts a nested capture keeps the front order
- test/tui/overlay-broker.vitest.ts: a blur inside the focus callback keeps the released intent
- test/extension/advanced-interactive.vitest.ts: a blur inside the focus callback keeps the overlay released
- test/tui/overlay-broker.vitest.ts: a hidden capturing focus whose show mounts a nonCapturing HUD keeps the HUD in front
- test/extension/advanced-interactive.vitest.ts: a hidden capturing focus whose onFocus mounts a nonCapturing HUD keeps the HUD in front
- test/tui/overlay-broker.vitest.ts: a newer focus from the release callback survives a stale blur
- test/tui/overlay-broker.vitest.ts: a newer focus from the release callback survives a stale hide
- test/extension/advanced-interactive.vitest.ts: a newer focus from the release callback survives a stale blur
- test/extension/advanced-interactive.vitest.ts: a newer focus from the release callback survives a stale hide
- test/tui/overlay-broker.vitest.ts: a re-show during the suspend release wins over the suspension
- packages/pi-tui/test/overlay-non-capturing.test.ts: a focus() issued from onBlur is not overwritten by the outer transition
- test/extension/advanced-interactive.vitest.ts: an onBlur re-focus is not overwritten by a capturing mount
- test/extension/advanced-interactive.vitest.ts: an onBlur re-focus is not overwritten by a blur release
- test/extension/advanced-interactive.vitest.ts: a newer focus from the detach seat release is restored after a fullscreen swap
- test/extension/advanced-interactive.vitest.ts: a newer focus from the modal suspension release wins on settle
- test/tui/overlay-broker.vitest.ts: a newer focus from the detach seat release is restored after the swap
- test/tui/overlay-broker.vitest.ts: a newer focus during the modal release wins on settle
- packages/pi-tui/test/overlay-non-capturing.test.ts: a transition to a target unfocused from onBlur is not installed
- test/extension/advanced-interactive.vitest.ts: a pending focus target blurred from the previous onBlur is not installed
- test/extension/advanced-interactive.vitest.ts: a pending focus target hidden from the previous onBlur is not installed
- test/extension/advanced-interactive.vitest.ts: a pending focus target closed from the previous onBlur is not installed
- test/extension/advanced-interactive.vitest.ts: a pending focus target blurred from its own onFocus is not installed
- test/extension/advanced-interactive.vitest.ts: a pending focus target hidden from its own onFocus is not installed
- test/extension/advanced-interactive.vitest.ts: a pending focus target closed from its own onFocus is not installed
- test/integration/advanced-broker.vitest.ts: custom: a component that settles from onBlur closes its lease exactly once
- packages/pi-tui/test/overlay-non-capturing.test.ts: a pending target hidden via hideOverlay from onBlur is not installed
- packages/pi-tui/test/overlay-non-capturing.test.ts: an idempotently hidden pending target is not installed
- packages/pi-tui/test/overlay-non-capturing.test.ts: a later release of another target does not lose an earlier pending-target release
- test/tui/overlay-broker.vitest.ts: an explicit unfocus target set from onFocus is not overridden

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream promotes focusOrder and takes keyboard focus unconditionally in setHidden(false)/focus() and auto-focuses every capturing showOverlay; the fork adds an opt-in preserveOrder/preserveFocus and initialFocus:false used only by the host's internal restores. Upstream setFocusInternal installs the next focus unconditionally after the synchronous onBlur; the fork's focus revision lets the newer nested transition win instead. Upstream also installs a pending target that a synchronous onBlur released/hid/removed; the fork's focus-intent target check re-derives instead.

#### Retirement conditions

- Retire when upstream exposes a non-promoting overlay restore (or the host no longer suppresses and restores managed overlays), then run the HUD/order regressions.
- Retire the focus-revision guard when upstream makes a focus transition supersession-aware (or when no consumer re-enters focus from a callback), then run the onBlur-reentrancy regressions.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed upstream promotes focusOrder unconditionally in both setHidden(false) and focus(); the fork adds the minimal opt-in seam for host internal restores.

### X057 — Copy-source line filter for host presentation chrome (retired)

- Status: `REMOVED_UNUSED`
- Category: `PUBLIC_COMPONENT_CONTRACT`
- Risk: `LOW`
- Files: `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Retired by product decision (post-PR272 DIV retirement plan, PR C). The seam existed so that a selection crossing the host-owned expanded-user tail control (`▴ Collapse · …`) copied a blank row instead of the presentation label (the separator row it replaced for a non-final block, or an empty row for the final block, which reserved no separator). The product decision removed that dedicated tail row entirely: the whole-bubble BODY click is now the only disclosure affordance, no collapse label is painted on any surface, and the final block no longer reserves an extra presentation row. With no chrome inside the copyable transcript content the per-row copy-source override has no consumer, so TuiAltScreenOptions.selectionLineText, its private field, its constructor assignment and the getActiveSelectionText override are deleted; that method is the pinned upstream implementation again (apart from X024 line-head indent normalization), and the host no longer needs the painted-frame copy-blank-row cache (copyBlankRows) or the tail-slot hit bookkeeping.

#### Changed surface

- retired: TuiAltScreenOptions.selectionLineText (the optional per-row copy-source override) and its doc
- retired: the private selectionLineText field plus its constructor assignment
- retired: the getActiveSelectionText override lookup and the slicing of the override line (the rendered line is sliced again)

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: The removed override was the only reader of the field inside getActiveSelectionText; no other fork file referenced selectionLineText, and the surrounding selection helpers (getSelectionBounds, getSelectionColumns, sliceByColumn) are untouched.

**Inheritance / structural**
- None found (audited).
- Audit note: The option was a plain constructor field on TuiAltScreen; no subclass or structural edge consumed it, so no override/super path needs migration.

**Host**
- None found (audited).
- Audit note: The host DID consume the seam: src/tui-app.ts passed selectionLineText and returned an empty string for the expanded tail-control rows derived from its own messageRows hit geometry. That tail row and its copyBlankRows cache are retired in the same change, so the host paints no chrome inside the copyable transcript content any more and no host code needs migration — the retirement is a recorded product decision, not a no-consumer finding.

**Public / extension**
- None found (audited).
- Audit note: TuiAltScreenOptions is a public type, so removing an optional field is an intentional public API deletion for @xmoon76/pi-tui consumers; the published @xmoon76/dsh-pi-tui extension entries use their own structural types and never exposed this option, so no published extension contract loses a promise.

**Behavioral coupling**
- None found (audited).
- Audit note: Deliberate product tradeoff: a selection crossing the former tail location now copies the real rendered rows (there is no presentation row left to filter); word/line range computation, search and the mouse hit map keep reading the rendered line exactly as before.

#### Guarding tests

- retired: the five X057 cases in packages/pi-tui/test/tui-alt-screen.test.ts were deleted (copy-source filter, undefined-override passthrough, word range on the rendered line, non-empty-override range, filtered OSC 52 path); the independent copy/selection/word/double-click cases and the plain copySelection handler content assertions stay
- replacement coverage (host copy contract): test/extension/long-user-disclosure.vitest.ts pins that a copy across the expanded message carries no presentation label, that the last user row keeps its own line before the answer, and that selecting the complete expanded message copies its real text verbatim
- replacement coverage (disclosure): the rewritten long-user and pending disclosure suites pin the whole-bubble BODY click in fullscreen/Focus/compact plus the resize and stale-press fences, and assert that no `▴ Collapse` chrome is painted in any state (including the separator case that pins exactly one ordinary separator row between two expanded long users)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `YES`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: getActiveSelectionText is the pinned v1.1.0 implementation again: each selected row contributes its rendered line, sliced by the rendered column range and trimmed. The other local divergences that share this file (X024 indent normalization, X018/X028/X054 seams) are untouched, so the comparison is region-scoped.

#### Retirement conditions

- Product decision: no dedicated tail control row and no copy-source override; do not re-add a substitute label or a second disclosure affordance.
- The whole-bubble BODY click and Ctrl+O remain the disclosure owners, and the copy path stays upstream-verbatim.
- Recheck only if a future host surface paints presentation chrome inside copyable transcript content and upstream still exposes no hook for it.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Deletion evidence: selectionLineText, its field, its constructor assignment and the getActiveSelectionText override lookup are removed, and the host tail row, its height rule, its mount branch, userCollapseControlText, the copyBlankRows snapshot field and the selectionLineText wiring have no live source, test or documentation reference.
- Source evidence: packages/pi-tui/src/tui-alt-screen.ts getActiveSelectionText matches the pinned v1.1.0 implementation apart from the X024 indent rule, and the fork test file no longer contains a selectionLineText reference.
- Gate evidence: fork typecheck, the fork alt-screen suite, the rewritten disclosure suites, gate:pi-vendor-diff --strict and gate:pi-divergence-ledger pass with this record retired.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Retirement audit for the post-PR272 DIV retirement plan PR C. The seam was genuinely consumed by the host tail control; this retirement is a recorded product decision that removed that control, and the whole-bubble BODY click replaces the affordance.

### X058 — Viewport passthrough for a focused capturing overlay

- Status: `ACTIVE`
- Category: `LOCAL_UX`
- Risk: `MEDIUM`
- Files: `src/tui.ts`, `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host transcript-search box is a capturing overlay: it must keep KEYBOARD focus (typing must reach its Input, Esc/Ctrl+F/Enter are fixed overlay contracts), so `nonCapturing` is not an option. But while it is open the user must still be able to move around the transcript they are searching: wheel / Alt+wheel, PageUp/PageDown, scrollbar hover/drag, and background text selection outside the box. Upstream ties ALL of those to `hasOverlay()` / `isOverlayFocused()`: a focused overlay blocks the wheel, PageUp and PageDown (the early viewport-key return), `getScrollbarTargetAt` returns undefined whenever ANY overlay is visible, and the selection-anchor scrollView lookup is skipped under any overlay. A host-only implementation cannot restore those: the scrollbar hit-test/drag and the selection anchor live entirely inside TuiAltScreen, and reimplementing them in the host would duplicate pointer ownership rather than narrow it. The seam is therefore one optional boolean with a single predicate pair, and every non-opted-in overlay keeps the upstream behavior byte-for-byte.

#### Changed surface

- OverlayOptions.viewportPassthrough?: boolean — opt-in: the capturing overlay keeps keyboard focus and its own rectangle's pointer ownership, while the primary viewport additionally stays live for scroll/navigation the overlay did not consume.
- TuiBase.hasBlockingOverlay(): visible overlay that did NOT opt in (nonCapturing still blocks, exactly like hasOverlay()).
- TuiBase.overlayViewportPassthrough(): the FOCUSED visible overlay opted in AND no other visible overlay blocks the viewport.
- TuiAltScreen wheel guard, a PageUp/PageDown-only key allow-list, the scrollbar target guard and the selection-anchor guard consult those predicates.
- Host: src/tui/interaction/overlay-broker.ts isOnlyVisibleModal(handle) — the exemption is granted only when the search handle ITSELF is visible and no other visible modal exists (a modal that SUPPRESSES the search box hides it, so it cannot keep the exemption).

#### Dependency map

**Vendor internal**
- shouldDeferViewportInputToOverlay() keeps its upstream meaning for every overlay; the wheel path adds `&& !overlayViewportPassthrough()` on the deferral only, after the overlay-first dispatch (an event the overlay handles is never also applied to the background).
- The viewport key chain's early `shouldDeferViewportInputToOverlay()` return is NOT relaxed; a narrow pre-branch allows ONLY PageUp/PageDown through, so Home/End (top/bottom), Ctrl+U/Ctrl+D (halfPage), Up/Down and previous/nextPrompt stay available to the overlay's focused component.
- getScrollbarTargetAt and the selection-anchor scrollView lookup switch from hasOverlay() to hasBlockingOverlay(); these are the only two hasOverlay() call sites in tui-alt-screen.ts.
- The shared pageViewport() helper preserves the upstream page semantics (release never scrolls but is consumed when scrollable; a non-scrollable viewport falls through to onScrollBoundary and otherwise returns undefined; PAGE_SCROLL_OVERLAP unchanged).
- Audit note: All lookups are additive booleans read on the existing input paths; the painting, hit map, gesture liveness and copy paths are untouched.

**Inheritance / structural**
- The predicates live on TuiBase so TuiAltScreen reads its own private overlayStack without exposing entries, options, focusOrder or visibility.
- No subclass or structural edge: `viewportPassthrough` is a plain optional field on OverlayOptions, and the entry's options object is already retained by the stack.
- Audit note: The predicates are protected and cannot be overridden into a wider passthrough by a subclass without an explicit new API.

**Host**
- src/tui-app.ts startTranscriptSearch mounts the search overlay with viewportPassthrough: true; every other host overlay (model picker, task browser, question/approval, settings, history search) keeps the upstream block.
- The host's fullscreen router (routeInput) is unchanged: typing, Esc, Ctrl+F, Enter and Shift+Enter still win through the existing overlay key contract.
- src/tui-app.ts overlayBlocksTranscriptPointer consults overlayBroker.isOnlyVisibleModal(this.searchOverlay): a modal that suppresses/hides the search box (the search handle stays defined) blocks the transcript exactly like any other modal.
- Audit note: The option is inert on the main screen, where the terminal (not the fork) owns scrollback.

**Public / extension**
- OverlayOptions is a public type; the new field is optional and additive, so existing consumers compile and behave unchanged.
- The extension-facing TuiOverlayOptions surface is deliberately NOT widened: no plugin-facing behavior changes.
- Audit note: Absent option = upstream behavior.

**Behavioral coupling**
- Focused opted-in overlay, nothing above it: wheel/Alt+wheel scroll the primary viewport on both sides of the overlay rectangle; PageUp/PageDown page it; the scrollbar hovers and drags; background selection outside the rectangle works; the overlay keeps keyboard focus and receives every key it can consume.
- An ordinary modal stacked above stops the passthrough immediately (scrollbar and selection guards re-block); hiding it restores the passthrough.
- An event the overlay's component handles is still applied only to the overlay (overlay-first pointer dispatch and the mouse-result truncation are unchanged).
- Every overlay without the option (including nonCapturing ones) keeps the exact upstream viewport, scrollbar and selection blocking.
- A capturing modal stacked above the search box SUPPRESSES it (the box is hidden, not closed): background transcript disclosure stays blocked while that modal is up, and the passthrough resumes when it closes.
- Audit note: Guarded by packages/pi-tui/test/tui-alt-screen.test.ts (X058) plus the host fullscreen search-interaction and stacked-modal regressions.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: keeps the viewport interactive for a focused viewportPassthrough overlay (X058)
- packages/pi-tui/test/tui-alt-screen.test.ts: keeps the scrollbar and background selection live for a focused viewportPassthrough overlay (X058)
- packages/pi-tui/test/tui-alt-screen.test.ts: gives wheel and viewport keys to a focused overlay (default block, unchanged)
- test/tui/transcript-search-interaction.vitest.ts: fullscreen search keeps the viewport interactive without losing the search input focus
- test/app/focus-ui.vitest.ts: a modal that suppressed the search box blocks an outside-rectangle transcript disclosure, and closing it restores the passthrough (X058)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui.ts
- packages/tui/src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has no overlay option that keeps the primary viewport live under a capturing overlay; the fork adds one optional opt-in consulted only on the wheel deferral, the PageUp/PageDown allow-list, the scrollbar target guard and the selection-anchor guard. Default behavior is unchanged.

#### Retirement conditions

- Retire when upstream exposes an equivalent focused-overlay viewport passthrough (or the host stops needing a capturing, keyboard-focused search box), then run the X058 fork and host search-interaction regressions.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed upstream blocks wheel, PageUp/PageDown, the scrollbar and the selection anchor under ANY visible overlay; the fork adds one optional passthrough keyed on the focused opted-in overlay with no other blocking overlay.

### X059 — Stateful OSC 9;4 projection and terminal-specific heartbeat

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/index.ts`, `src/terminal.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Tern derives an Agent 'waiting_input' state from OSC 9;4 'paused' (9;4;4), which the boolean Terminal.setProgress(active) cannot express: false means idle, so a host that wants to show a user-blocked wait would have to write a clear first (a visible working -> idle -> waiting_input blink), and ProcessTerminal.stop() would not know that a physical state is still on the pane. The fork therefore keeps the boolean contract as-is and adds one optional stateful projection whose physical state is tracked independently of the keepalive timer. The same physical state machine also owns the active heartbeat: the logical unknown-progress working state is always projected as OSC 9;4 state 1 value 0, which keeps the pane working without forcing the strong indeterminate animation of state 3, while 'paused' remains 9;4;4. The periodic refresh is only required by terminals known to expire that state; repeating it on a persistent terminal is unnecessary and may restart their native progress animation.

#### Changed surface

- TerminalProgressState = 'clear' | 'indeterminate' | 'paused' (exported): the LOGICAL progress states this terminal can own. 'indeterminate' stays the compatibility name of the logical unknown-progress working state; its current PHYSICAL presentation is OSC 9;4 state 1 value 0.
- Terminal.setProgressState?(state) — optional and additive; an implementation that does not provide it keeps the boolean contract unchanged.
- ProcessTerminal.setProgressState: 'indeterminate' ALWAYS writes OSC 9;4;1;0 once per explicit projection and starts the 1 s heartbeat only on a terminal known to expire OSC 9;4 state (currently Ghostty / Monstar); 'paused' stops the heartbeat and writes OSC 9;4;4 with NO intermediate 9;4;0; 'clear' stops the heartbeat and writes OSC 9;4;0.
- shouldKeepTerminalProgressAlive(env) is the positive allowlist for that heartbeat, snapshotted once at ProcessTerminal construction; persistent terminals (Tern, Kitty, WezTerm, Windows Terminal, unknown) receive no periodic 9;4;1;0 refresh.
- A repeated explicit projection still writes its own bytes and starts no second interval.
- ProcessTerminal.setProgress(active) delegates to the stateful primitive (true -> indeterminate, false -> clear) and keeps its one-write-per-explicit-call behavior, timer ownership and dedupe semantics; the WORKING payload it writes is now OSC 9;4;1;0 (the clear payload is unchanged). paused -> indeterminate resumes the heartbeat only where the terminal requires it.
- ProcessTerminal.stop() clears EVERY non-clear physical progress state, not only a heartbeat-backed one, so a paused state cannot leak into the shell or an $EDITOR that takes the terminal next.
- Host: src/tui-app.ts reconciles the effective pane state from THREE inputs — the authoritative main-Agent running truth, the canonical RunPhase, and the lifecycle-owned agentInputWait fact (whether the Agent is BLOCKED on the presented wait); only a Tern terminal consumes setProgressState (every other terminal keeps the plain boolean projection).
- Host: the persisted terminalProgress preference (default 'on') gates the PHYSICAL projection only. While it is 'off' the desired logical state keeps folding from the same three authoritative inputs but no active/paused bytes are written, disabling asserts one clear through the existing low-level clear path, and every reacquisition while off asserts clear. The preference never changes the running/RunPhase/agentInputWait fold.

#### Dependency map

**Vendor internal**
- The physical progress state is tracked next to (never derived from) the keepalive interval, because 'paused' is a real state with no interval; stop()'s clear predicate reads that field.
- clearProgressInterval() remains the single timer-ownership point; setProgressState('indeterminate') reuses it and never starts a second interval.
- shouldKeepTerminalProgressAlive(env) decides whether indeterminate owns a 1 s refresh interval; the policy is snapshotted once at construction, so a later env mutation cannot flip a live terminal's timer policy.
- An explicit indeterminate projection always writes one OSC 9;4;1;0 regardless of the heartbeat policy.
- Repeated explicit setProgress(true) / setProgressState('indeterminate') must not create a second interval.
- Audit note: The behavior changes for an existing caller are: stop() also clears a physically paused state (which the boolean API could never leave behind); the 1 s active refresh narrows to terminals that expire OSC 9;4 state; and the logical unknown-progress working state is now written as OSC 9;4;1;0 instead of 9;4;3. Every explicit projection still writes exactly once per call and keeps the timer/dedupe semantics; only the working payload changed.

**Inheritance / structural**
- ProcessTerminal implements the Terminal interface; the new member is optional, so structural/test implementations that only provide setProgress stay assignable.
- No subclass edge: the method is a plain public method on ProcessTerminal, and TerminalProgressState is a closed string union.
- Audit note: An implementation without setProgressState is untouched and keeps the upstream boolean behavior.

**Host**
- src/tui-app.ts owns the effective state: reconcileTerminalProgress() runs from setTerminalProgress() and from every activity projection (projectActivity), so a wait opening or settling while the main Agent runs moves the pane immediately — including the question FIFO handover, where the phase is unchanged but the new flow's agentInputWait is not.
- Only a wait the main Agent is BLOCKED on pauses the pane: agentInputWait is supplied by the interaction lifecycle that owns the wait (the LIVE foreground Agent question wait and the Agent approval port pass true; a CONTINUED late-answer form whose Agent already continued, the /login authorization prompt and every other Client-local flow stay false), so neither the canonical phase nor the interaction SOURCE alone can claim waiting_input.
- The Tern-only guard keeps the richer method off every non-Tern path (plan §9.2), and a Tern terminal that lacks setProgressState fails soft to the boolean working/clear projection (plan §9.3).
- The PR #230 ownership lifecycle is preserved: while the TuiApp does not own the terminal the desired state is only folded, and every screen (re)start re-asserts the CURRENT effective state.
- The terminalProgress preference gates only the physical write: setTerminalProgressEnabled(false) asserts one clear and then suppresses active/paused writes while the desired logical state keeps folding; (re)enabling reprojects the current effective state immediately, and an acquisition while disabled asserts clear. It is a presentation gate, never a second Agent-state authority.
- Audit note: Guarded by test/app/terminal-progress-lifecycle.vitest.ts (the Tern waiting_input section: the real Agent-port positives, the /login local negative, the CONTINUED live->continued handover negative, the FIFO handover flips and the lifecycle restores; plus the terminalProgress on/off gate) and test/app/tern-terminal.vitest.ts (the pure mapping).

**Public / extension**
- Terminal and the new TerminalProgressState are public package types; the method is optional and additive, so existing consumers compile and behave unchanged.
- The extension-facing public API is deliberately not widened: no plugin-facing capability or option is added.
- Audit note: Absent method = upstream behavior.

**Behavioral coupling**
- indeterminate always emits one OSC 9;4;1;0, and Ghostty / Monstar keep refreshing it every 1 s.
- Tern and other persistent terminals receive no periodic 9;4;1;0 refresh, and a repeated explicit active starts no second interval.
- indeterminate -> paused stops any heartbeat and writes 9;4;4 directly, with no 9;4;0 between them.
- paused -> indeterminate writes 9;4;1;0 and resumes the heartbeat only where the terminal requires it; paused -> clear writes 9;4;0.
- paused / indeterminate -> stop() writes 9;4;0 exactly once and leaves no timer; a stop() after an explicit clear writes no second clear.
- boolean setProgress(true/false) preserves its true->indeterminate / false->clear LOGICAL mapping and exactly one write per explicit call; the working physical payload is now 9;4;1;0 (the clear payload is unchanged).
- A host screen restart while paused re-asserts paused on the new screen; heartbeat policy does not change host ownership semantics.
- Audit note: Guarded by packages/pi-tui/test/terminal.test.ts (X059) plus the host terminal-progress lifecycle regressions (the real-OSC disposal case pins Ghostty for the heartbeat + teardown evidence).

#### Guarding tests

- packages/pi-tui/test/terminal.test.ts: shouldKeepTerminalProgressAlive is a Ghostty/Monstar allowlist and denies persistent/unknown terminals (X059)
- packages/pi-tui/test/terminal.test.ts: a persistent terminal's indeterminate writes ONE 9;4;1;0 and starts no heartbeat (X059)
- packages/pi-tui/test/terminal.test.ts: the heartbeat policy is snapshotted at construction and a later env change cannot flip it (X059)
- packages/pi-tui/test/terminal.test.ts: Ghostty keeps the 1 s indeterminate heartbeat and starts no second interval (X059)
- packages/pi-tui/test/terminal.test.ts: indeterminate -> paused on Ghostty stops the heartbeat and writes paused directly (X059)
- packages/pi-tui/test/terminal.test.ts: a persistent terminal's indeterminate -> paused has no heartbeat and no intermediate clear (X059)
- packages/pi-tui/test/terminal.test.ts: Ghostty's paused -> indeterminate resumes the 1 s heartbeat (X059)
- packages/pi-tui/test/terminal.test.ts: a persistent terminal's paused -> indeterminate writes one 9;4;1;0 and starts no heartbeat (X059)
- packages/pi-tui/test/terminal.test.ts: setProgress(true/false) writes its working/clear bytes once per explicit call (X059)
- packages/pi-tui/test/terminal.test.ts: writes OSC 9;4;4 for paused with no intermediate clear (X059)
- packages/pi-tui/test/terminal.test.ts: paused -> clear writes the clear sequence and stops every timer (X059)
- packages/pi-tui/test/terminal.test.ts: stop() clears a PHYSICALLY paused state exactly once and leaves no keepalive (X059)
- packages/pi-tui/test/terminal.test.ts: stop() clears a one-shot indeterminate state and leaves no timer (X059)
- packages/pi-tui/test/terminal.test.ts: stop() clears an ACTIVE heartbeat state and leaves no interval (X059)
- packages/pi-tui/test/terminal.test.ts: stop() after an explicit clear writes no second clear (X059)
- test/app/tern-terminal.vitest.ts: the Tern progress state needs a wait phase AND a proven Agent-blocking wait
- test/app/terminal-progress-lifecycle.vitest.ts: the Tern waiting_input section (real Agent approval/question positives, parked attention, the /login local negative, the CONTINUED live->continued handover negative, the FIFO handover flips, owner fence, stop/$EDITOR/fullscreen restores), the terminalProgress on/off presentation gate (disable asserts one clear and suppresses active/paused writes, re-enable reprojects the current truth, acquisition while off asserts clear, the desired state keeps folding while suppressed) and the real-OSC disposal case pinned to Ghostty (heartbeat interval + teardown)
- test/app/terminal-progress-settings.vitest.ts: the terminalProgress parser default/invalid fallbacks and the /settings row (default render, invalid fallback, immediate runtime setter, whole-document persistence, reopen)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/terminal.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream's Terminal exposes only setProgress(active) over OSC 9;4 clear/indeterminate and refreshes indeterminate periodically; its stop() clears progress only when the keepalive interval was running. The fork adds one optional stateful projection ('paused' = OSC 9;4;4 without a transient clear), tracks the physical state separately from the keepalive, makes stop() clear any non-clear state, restricts the 1 s active heartbeat to terminals known to expire OSC 9;4 state, and presents the logical unknown-progress working state as OSC 9;4;1;0 instead of state 3. Explicit true/false LOGICAL state mapping and the one-write-per-explicit-call behavior remain compatible; the working physical payload intentionally changed from OSC 9;4;3 to OSC 9;4;1;0.

#### Retirement conditions

- Retire or replace when upstream gains an equivalent stateful/paused OSC 9;4 progress API (or the host stops needing a waiting_input pane state), then run the X059 fork terminal regressions and the host terminal-progress lifecycle regressions.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Re-audited the whole OSC 9;4 physical state machine after the heartbeat convergence and the working-encoding change. The three-state LOGICAL projection is unchanged (clear / unknown-progress working / paused); its WORKING physical payload is now OSC 9;4;1;0 instead of 9;4;3, so the boolean contract no longer keeps its exact working bytes (it keeps one write per explicit call, its true->indeterminate / false->clear mapping and the clear payload). The paused state is optional and consumed by the Tern ANSI path only, and the widened lifecycle rule (stop() clearing a physically paused state) is unchanged. The previous universal 1 s active refresh was narrowed to terminals known to expire OSC 9;4 state (Ghostty / Monstar); persistent terminals including Tern are one-shot. The host-side consumer contract is THREE inputs (main-Agent running + canonical RunPhase + the lifecycle-owned agentInputWait) plus the terminalProgress presentation gate: a re-vendor or retirement audit must keep the third input, never collapse it back to the phase alone, and must not let the gate become a second Agent-state authority.

### X060 — Narrow OSC 11 background observation for the host's Theme: auto

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/tui.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host decides Dark/Light from the terminal's default BACKGROUND only. Upstream's queryTerminalColors writes a full OSC 10 + OSC 11 + OSC 4 x16 transaction and needs a sentinel to know when a burst ended; the fork instead exposes one narrow OSC 11 observation, so the host never issues the full transaction, never depends on a sentinel that another layer could claim or that a key could imitate, and never leaves a timed-out query holding the wire. Upstream's full API stays available verbatim for consumers that need the foreground or the palette.

#### Changed surface

- TUI.queryTerminalBackgroundColor({ timeoutMs }) (TuiBase implementation) returning Promise<RgbColor | undefined>
- exactly one OSC 11 query (`ESC ] 11 ; ? BEL`) per observation: no OSC 10, no OSC 4 palette, no DA1 and no DSR request
- one in-flight observation per screen: a concurrent call shares the same promise instead of writing a second query
- the timeout resolves undefined, and stop() releases the pending observation and its timer so a stopped screen never applies a late result
- no request-id correlation: the value is an observation of the CURRENT terminal background, not a reply strictly attributable to one request; callers own the still-relevant guard (screen identity, stopped screen, newer explicit choice)
- once ANY screen in this process has issued an observation, a well-formed OSC 11 reply (a stray, late or cross-screen one included) is consumed at the TUI layer and can never reach the editor or a raw input listener: the physical terminal input chain is shared while an observation belongs to one screen, so forwarding such a reply would surface it as user activity on whichever screen owns the terminal now. A process that only uses upstream's API keeps upstream's forwarding behavior
- the narrow seam is served from the same parse as queryTerminalColors, so a concurrent full query still records the reply

#### Dependency map

**Vendor internal**
- TuiBase owns the in-flight observation; TuiMainScreen and TuiAltScreen inherit it, and ProcessTerminal is untouched (upstream DA/keyboard semantics, X016).
- Audit note: No vendor-internal caller exists: the seam is consumed by the host through the TUI interface.

**Inheritance / structural**
- None found (audited).
- Audit note: No inheritance edge is introduced or relied on; the seam is a TuiBase method like the rest of the interface.

**Host**
- TuiApp.runAutoDetect observes the ACTIVE screen and drops the result when the active screen changed while it was in flight; Emoji/themeOptOut and shouldApply guards are unchanged.
- TuiApp.trackTerminalTheme toggles Mode 2031 only and never samples; the boot wiring keeps autoDetectTheme as the single sample, and the live scheme-report listener respects the colour opt-out now that enabling Mode 2031 makes such reports reachable.
- TuiApp.start() re-registers the per-screen scheme fan-out, so a full stop/start keeps receiving reports, and the live-report listener is registered once for every persisted theme, so a runtime switch to auto (which enables Mode 2031) is heard as well.
- Audit note: The host is the primary consumer; the narrow seam replaced its use of the full transaction.

**Public / extension**
- The accessor is part of the public TUI interface (structural types only) and resolves to RgbColor | undefined, so no internal class or terminal object leaks.
- Audit note: Additive public surface; upstream's queryTerminalColors contract is unchanged.

**Behavioral coupling**
- one query and one reply per observation; coalesced concurrent calls; bounded timeout; stop() releases the pending resolver and timer
- OSC 11 replies are consumed on screens that use the seam, while ordinary keys, modified keys (e.g. legacy Shift+F3 `CSI 1;2R`) and other color replies still flow
- Audit note: The seam intentionally does not implement per-request pairing; that limit is documented on the API and pinned by a test.

#### Guarding tests

- packages/pi-tui/test/terminal-background-query.test.ts: one OSC 11 query and no OSC 10/4/DA1/DSR traffic; coalesced concurrent calls; timeout then a consumed late reply; a late reply after a new observation counts as the current observation; stop() releases the pending observation; an unowned background reply landing on ANOTHER screen is consumed there; ordinary and modified keys plus other color replies still flow; a concurrent full query still records the reply
- test/app/settings-theme-boot.vitest.ts: narrow OSC 11 observation, bright/dark palettes, COLORFGBG fallback, silent-terminal no-op, active-screen detection, canceled observation and input isolation across Main/Fullscreen swaps in both directions, coalescing, stale observation refusal, late reply isolation, colour opt-out, return to regular, and full app stop/start live reports
- test/app/settings-theme-boot.vitest.ts: Mode 2031 follows the tracking choice across a Main/Fullscreen switch, and tracking never samples the terminal
- test/app/settings-theme-boot.vitest.ts: the boot wiring samples once through autoDetectTheme, enables tracking without sampling, a live scheme report only changes the theme while the preference is auto, and a live report cannot bypass the colour opt-out
- packages/pi-tui/test/terminal-colors.test.ts: the upstream full-query suite stays verbatim and green next to the narrow seam

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui.ts
- packages/tui/src/terminal-colors.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has no background-only accessor: queryTerminalColors writes the OSC 10 + OSC 11 + OSC 4 x16 burst plus a DA1 request, attributes replies FIFO to the oldest pending query, and forwards unowned color replies to the input pipeline. The fork keeps that method verbatim and adds the narrow observation, which writes one OSC 11 query, coalesces per screen, resolves undefined on timeout or stop, and consumes OSC 11 replies process-wide once the seam is in use.

#### Retirement conditions

- Upstream gains a background-only accessor with the same host-visible guarantees (coalescing, bounded timeout, input isolation).
- Or the host stops needing terminal background detection.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Introduced in PR #272 as the replacement for the retired X008 serialization. Scope checked against both screens and the shared terminal input chain (a reply that outlives its observation must not become user activity on the screen that owns the terminal now, including across a Main/Fullscreen swap in either direction), the host boot/track wiring (Mode 2031 enablement must not bypass the colour opt-out), the shared TUI color consumer parse order, the upstream full-query suite, and the modified-key input path.

### X061 — Structured value parts and a reserved label column for the SettingsList value slot

- Status: `REMOVED_UNUSED`
- Category: `PUBLIC_COMPONENT_CONTRACT`, `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/components/settings-list.ts`, `src/index.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The original first-party state chips (`[current]`/`[default]`) used the vendored value slot, which truncated its text by RAW width after the label column has taken `min(36, longest label)` cells. Three defects follow from the renderer owning that layout: a chip is cut in half (`[defaul`), a separator can survive without the chip it joined, and a label wider than its column overflows the row so the value slot — the only in-row `current` signal — leaves the painted row entirely, at 120 columns as well as at the 44-column floor. The host cannot repair this through the public surface: only `render(width)` knows the final value width, so no call-site string can be shaped correctly, and duplicating the layout math in every caller would drift from the fork. Upstream has neither the structured slot nor the label clamp.

#### Changed surface

- `SettingItem.valueParts?: readonly SettingValuePart[]` (`{ kind: 'chip' | 'text'; text: string }`) — a structured, whole-unit replacement for the value slot; `currentValue`, `values`, `updateValue` and `activateItem` semantics are untouched (the parts are a paint-time display fact)
- the value slot keeps the longest WHOLE prefix of `valueParts` that fits its budget and never cuts a part; a kept prefix never ENDS on a `text` part, so a dropped chip takes its separator with it (`fitValueParts`)
- the label column is clamped to `min(36, longest label, width - widest chip - 6)` (the same fixed-cell budget the value slot uses) and the label itself is truncated with `…` to that column (`stateReserveWidth`), so one chip is reserved and no painted row exceeds `render(width)`
- no `valueParts` => the VALUE field keeps its historical expression (`truncateToWidth(currentValue, valueMaxWidth, '')`) byte-for-byte; the LABEL-column clamp is GLOBAL, so every row whose label exceeds its column (a user `/skills` name, a dynamic command/keybinding label) now clips with `…` instead of painting past its column
- `SettingValuePart` is exported from the package entry next to `SettingItem`

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: No vendor-internal consumer read valueParts or fitValueParts; both were removed with the restored upstream SettingsList.

**Inheritance / structural**
- None found (audited).
- Audit note: No inheritance edge depended on structured value parts or label clamping.

**Host**
- None found (audited).
- Audit note: Audited Host src/** and tests: zero production callers; the only wrapper, TuiApp.openSettings, had zero production callers and was deleted, and no Host component passes valueParts.

**Public / extension**
- None found (audited).
- Audit note: SettingValuePart and valueParts were removed from the package entry; no public extension consumer referenced them.

**Behavioral coupling**
- None found (audited).
- Audit note: The label clamp and whole-part rendering no longer exist; settings-list.ts matches the pinned upstream renderer.

#### Guarding tests

- packages/pi-tui/test/settings-list.test.ts: restored upstream search and page-key cases remain; the fork-only valueParts cases were retired

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/settings-list.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream's `SettingItem` has no structured value slot: the renderer pads the label to `min(36, longest label)` but never CLAMPS it, and truncates the value with a raw `truncateToWidth`. A label wider than its column therefore overflows the row, and a chip in the value slot can be sliced (`[defaul`) or pushed out of the paint. The fork adds `valueParts` (longest whole prefix, trailing-separator trimming) and closes the label column to the width it allocates (the clamp is global; the value field's plain-string path is unchanged).

#### Retirement conditions

- Product decision: no structured valueParts slot and no label-clamp divergence; SettingsList renders from the pinned upstream implementation.
- Keep packages/pi-tui/src/components/settings-list.ts byte-identical to upstream and keep SettingValuePart out of the package entry.
- Recheck only if a future product surface needs whole-unit value chips and cannot shape the value string through the public theme API.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Deletion evidence: SettingValuePart, fitValueParts, the label-clamp logic and the fork-only valueParts tests were removed; packages/pi-tui/src/components/settings-list.ts is byte-identical to pinned v1.5.0 blob b5e4d1b8ce6d4e105c6b52f5e8c4d61779a10c5b, and src/index.ts no longer exports SettingValuePart.
- Audit evidence: zero Host production callers of valueParts or SettingValuePart; the zero-caller TuiApp.openSettings wrapper and settingsListTheme were deleted and the /settings workspace keeps all five real legs green.
- Gate evidence: fork typecheck, full fork tests, fork build, targeted Host tests, gate:pi-surface-compat, gate:pi-divergence-ledger, gate:pi-vendor-diff --strict, root build/typecheck/test:bundle and mise run check pass.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: PR 1 pre-revendor retirement audit: zero production consumers; the fork-only structured value slot was removed and settings-list.ts restored byte-identical to pinned v1.5.0. The deleted TuiApp.openSettings had no production callers.

### X062 — A row's search basis kept separate from its painted label

- Status: `REMOVED_UNUSED`
- Category: `PUBLIC_COMPONENT_CONTRACT`, `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/components/settings-list.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A SettingsList caller can abbreviate a long row label for its column, but searching only item.label hides keywords from the omitted middle of the name. The optional searchText separates the complete search basis from the painted label without changing identity or label-only fallback. The original first-party pickers motivated this public component seam; their presentation owners have since changed.

#### Changed surface

- `SettingItem.searchText?: string` — an optional search basis for a row whose painted `label` is not what the user should be able to type.
- `SettingsList.applyFilter()` filters on `item.searchText ?? item.label`; absent `searchText` the label is the search basis byte-for-byte as before.

#### Dependency map

**Vendor internal**
- None found (audited).
- Audit note: No vendor-internal consumer read searchText; applyFilter was restored to the upstream label-only search.

**Inheritance / structural**
- None found (audited).
- Audit note: No inheritance edge depended on searchText.

**Host**
- None found (audited).
- Audit note: Audited Host src/** and tests: zero callers of searchText; TuiApp.openSettings was deleted and Host pickers keep their own SearchablePicker search contract.

**Public / extension**
- None found (audited).
- Audit note: searchText was removed from SettingItem; no public extension consumer referenced it.

**Behavioral coupling**
- None found (audited).
- Audit note: Absent searchText, upstream search on item.label is the sole SettingsList search behavior.

#### Guarding tests

- packages/pi-tui/test/settings-list.test.ts: restored upstream search and page-key cases remain; the fork-only searchText cases were retired

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/settings-list.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream's `SettingsList` filters its items on `item.label` too, but upstream has no row that abbreviates its label for the column, so the two never diverge there. The fork adds the optional `searchText` split so a caller can abbreviate for the column without hiding the name from the search.

#### Retirement conditions

- Product decision: no searchText split on the vendored SettingsList; Host pickers own their search fields.
- Keep settings-list.ts byte-identical to upstream and keep the label as the only SettingsList search basis.
- Recheck only if a Host surface returns to the vendored SettingsList with an abbreviated painted label.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- Deletion evidence: SettingItem.searchText and the fork searchText filter branch were removed; packages/pi-tui/src/components/settings-list.ts is byte-identical to pinned v1.5.0 blob b5e4d1b8ce6d4e105c6b52f5e8c4d61779a10c5b, and the X062 fork tests were retired.
- Audit evidence: zero Host production callers of searchText; Host SearchablePicker retains its own search contract and the /settings workspace keeps all five real legs green.
- Gate evidence: fork typecheck, full fork tests, fork build, targeted Host tests, gate:pi-surface-compat, gate:pi-divergence-ledger, gate:pi-vendor-diff --strict, root build/typecheck/test:bundle and mise run check pass.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: PR 1 pre-revendor retirement audit: zero production consumers; the fork-only searchText field and filter were removed and settings-list.ts restored byte-identical to pinned v1.5.0.

### X063 — A read-only Down-boundary seam on the Editor's own visual-line classifier

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host's Task Quick on-demand entry (Phase 3B/B4-B) must fire on a Down press at the editor's last VISUAL line only. The visual boundary lives entirely inside the fork editor: soft word-wrap, CJK/astral width, empty lines, history browsing, autocomplete, jump mode and bracketed paste all change what Down means, and the Editor's own render layout plus its private wrap-map classifier and transient mode flags are the only sources that can prove the painted boundary and live Down behavior. The host cannot re-derive it from the public surface — a `cursor.line === lastLine` or character-count guess answers the LOGICAL line, not the wrapped one, and re-implementing the wrap would drift from the exact layout the user sees. Upstream has no such seam.

#### Changed surface

- `protected canYieldDownAtLastVisualLine(expectedLayoutWidth: number, knownOnLastVisualLine?: boolean): boolean` — the live Down admission classifier; plus `protected isOnLastVisualLineRaw(expectedLayoutWidth: number): boolean` — an O(1), width-guarded read of the last rendered visual boundary. Both methods are synchronous, read-only and side-effect free.
- `public onVisualLineBoundaryChanged?(reason: 'navigation' | 'autocomplete' | 'history' | 'paste' | 'programmatic' | 'jump', onLastVisualLine: boolean): void` — an observation-only callback fired after every editor transition that can change the Down-admission fact; the payload carries the transition CLASS plus the post-transition raw boundary state. It includes navigation moves, autocomplete open/close, history recall, paste completion, programmatic changes, and jump arm/cancel/completion/abort. The host may consume the boundary in the same editor turn without rebuilding the wrap map; an onChange invalidates the host's rendered-layout snapshot until the next Editor render republishes it.
- True only when `lastWidth === expectedLayoutWidth`, the cursor is on the last VISUAL line of the editor's own wrap map, and NO transient mode owns Down: `historyIndex === -1`, `autocompleteState === null`, `jumpMode === null`, `isInPaste === false`.
- `expectedLayoutWidth` must be the SAME layout width `render()` derived for the painted frame, so a stale caller width can never classify against a wrap map the user is not looking at.
- No private field becomes public, no wrap logic is duplicated, and the editor's own key routing, cursor and document are untouched: the callback payload is computed from the moving code's own wrap-map facts, and the host can pass that current fact back through the protected classifier without another boundary-map build.
- The host `TuiEditor` subclass exposes `canEnterTaskQuickFromDown(physicalWidth, knownOnLastVisualLine?)` and `isOnLastVisualLineRawForHost(physicalWidth)` over the protected fork methods (host-side code, not this ledger). Both fork deltas serve the same host consumer; no public package surface changes.

#### Dependency map

**Vendor internal**
- The live classifier reads the existing private state (`lastWidth`, `buildVisualLineMap`, `findCurrentVisualLine`, `historyIndex`, `autocompleteState`, `jumpMode`, `isInPaste`) through `isOnLastVisualLine`. The raw accessor copies the current cursor/line facts from `render()`'s already-computed `layoutLines`; no vendored caller behavior changes and no vendored component consumes either method.
- The live classifier keeps ordinary printable-key input paths free of a new editor content scan. Navigation publishes its own map facts; mode/programmatic notifications build one authoritative map only when no facts exist. The raw accessor reuses the render's layout facts in O(1), so an onChange-only edit adds neither a second map build nor a Footer compose when boundary, row count and hint ownership are unchanged.
- Audit note: No vendor-internal consumer exists; the fork method is consumed exclusively through the host subclass.

**Inheritance / structural**
- Exactly one inheritance edge relies on X063: `TuiEditor extends Editor` (`src/tui/interaction/tui-editor.ts`) calls both protected methods through its admission and raw-boundary host wrappers. No other subclass exists in the bundle, and both fork methods remain `protected`, invisible to non-subclass consumers including the public Extension API.
- Audit note: The structural edge is the intended contract: a read-only capability granted to the first-party subclass only.

**Host**
- `src/tui/interaction/tui-editor.ts` — `canEnterTaskQuickFromDown(physicalWidth, knownOnLastVisualLine?)` derives layout width with the same clamped-padding rule as `render()` (including physical width 4), requires prompt input mode, and delegates transient-mode gates to the seam. Its render observer publishes physical/layout widths, the raw boundary and Editor row count from the just-rendered component.
- `src/tui-app.ts` — `quickDownEligible()` remains the single route/hint admission. Footer composition consumes a current X063 fact or the latest matching-width Editor render snapshot; ordinary onChange invalidates the host snapshot and waits for the next rendered layout, while live key routing without an event still uses the classifier. The render observer coalesces boundary-eligibility and Editor geometry changes, and corrects a fail-closed resize compose. The predicate still requires the real focused host editor and no higher-priority owner; the local bool alone never routes input.
- Audit note: The host consumes the seam through one guarded predicate; the seam never decides routing by itself.

**Public / extension**
- Both fork methods are `protected` on the vendored `Editor` class and are NOT re-exported, declared, or reachable through the package entry (`src/index.ts`) or any public structural type — the public Extension Editor API is unchanged.
- Audit note: No public surface change: a plugin editor sees the same class shape as before.

**Behavioral coupling**
- an empty editor and a cursor at the end of the last line yield true on a live painted frame
- a hard-multiline draft answers false above the last visual line and true only after Down reaches it
- a soft-wrapped single logical line answers false on middle segments and true only on the last segment (the boundary a logical-line classifier gets wrong)
- history browsing, an open autocomplete dropdown, armed jump mode and an in-flight bracketed paste each force false, and return to true only when the editor itself leaves the mode
- a caller width that does not match the latest Editor-rendered layout forces false until Editor renders at that width; the raw-boundary accessor shares this width guard
- the seam consumes nothing: a real Down after a false answer still moves the cursor natively
- the boundary-notification callback fires with the transition class and post-transition raw boundary on admission-affecting transitions, including navigation, autocomplete open/close, history, paste, programmatic edits and jump arm/cancel/completion/abort; host same-turn admission consumes the published fact without a second map build, while onChange-only text rewrap uses the next render's layout snapshot without another map build, with raw-snapshot equivalence verified at exact-fit, wrap, trailing-space, wide/astral and trailing-blank-line edges
- Audit note: The seam answers one question — may a real Down leave this editor at its last visual line — and owns no state.

#### Guarding tests

- packages/pi-tui/test/editor-task-quick-boundary.test.ts: live-frame and hard/soft-wrap boundary witnesses; transient history/autocomplete/jump/paste gates; stale-width guard; native Down preservation; jump arm/no-match completion/control abort reason; and known-fact consumption and raw snapshot/map edge equivalence without a second map build; test/app/task-quick-interaction.vitest.ts: zero same-layout input composes/map builds, rewrap and resize correction, width-4 clamp, and coalesced same-turn payloads

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream's `Editor` keeps `isOnLastVisualLine` and mode flags private with no protected classifier, raw-boundary accessor or transition callback. The fork adds those two protected read-only seams and observation-only `onVisualLineBoundaryChanged` facts; the host may consume a current event fact during the same compose, while onChange-only rewrap consumes Editor.render's already-computed layout facts and composes Footer only when hint-relevant layout/owner facts change. The fork does not alter native wrapping, history, autocomplete, jump or paste behavior.

#### Retirement conditions

- Upstream gains equivalent safe read-only classifier/raw-boundary seams plus transition facts (or one callback that also covers text-only rewrap) the host can consume instead.
- Or the host no longer needs the editor's visual Down boundary (the Task Quick on-demand entry is retired or re-owned).

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Introduced for Phase 3B/B4-B (the implementation plan's X061 slot; renumbered X063 because rollout PR5b claimed X061/X062 — Owner-approved 2026-10-14). The 2026-10-15 delta rechecks the fork input path, single host subclass, package entry and callback facts, including same-turn boundary consumption and jump completion/abort.

### X064 — Narrow Editor seams for the scoped submit bridge and the real Undo-history lifetime of draft images

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/components/editor.ts`, `src/undo-stack.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The composer preview must keep a draft image's bytes alive exactly as long as the HOST EDITOR's real Undo history can still restore its canonical placeholder, and it must carry the submitted images across the synchronous submit clear until the existing business owner takes its own attachment reservation. Three facts live only inside the fork Editor: (a) submitValue()/undoStack are private, so the host cannot bracket the clear + synchronous onSubmit dispatch; (b) setText('') pushes an undo snapshot, so a host clear that does NOT retire the history needs its own seam; (c) nothing can inspect which snapshots reference an image, so a consumer-only design guessed from backend acceptance/settlement and leaked or released the wrong retention. The Owner explicitly authorized this minimal fork exception (A) after external findings established the consumer-only lifecycle could not stay consistent; the scope stayed limited to these narrow seams (no generic UndoStack API, no Editor rewrite).

#### Changed surface

- `public onBeforeSubmitClear?: (text: string) => (() => void) | undefined` — called by submitValue() with the expanded submitted value BEFORE the clear. The host reserves submission-time resources and returns a ONE-SHOT release; submitValue() runs it in a `finally` after `clearDraftAfterSubmit()` + the synchronous `onSubmit(value)` dispatch (success and throw). A throwing hook aborts the submit before any clear.
- `public onUndoHistoryRetired?: () => void` — fired by clearDraftAfterSubmit() AFTER `undoStack.clear()` and BEFORE `onChange('')`. It is the only signal that the editor's real undo history is gone; prompt history (`clearHistory()`) and `setText()` never fire it.
- `public replaceTextUndoable(text, cursor): void` — replaces the whole document as ONE real undoable edit: cancels autocomplete/history browsing, pushes the pre-edit snapshot, installs the text/cursor while keeping surviving paste entries, and fires onChange. The host uses it for the composer preview image removal so a following Undo restores exactly the removed occurrence (setTextAndCursor() deliberately records nothing).
- `public undoImagePlaceholders(): ReadonlySet<string>` — the canonical draft-image placeholders (`[image #<id> (<w>×<h>)]`) referenced by SOME current undo snapshot, in raw document lines or stored paste bodies. Maintained incrementally on push/pop/clear/trim. The paste-body helper cache is bounded (8 entries) and only stores bodies containing a canonical placeholder, so historical/ordinary large pastes are never retained by it.
- `private submitValue(): void` — computes the submitted value, calls onBeforeSubmitClear() (pre-clear), delegates the clear to clearDraftAfterSubmit(), fires onSubmit(value), and releases the bridge in a `finally`.
- `public clearDraftAfterSubmit(): void` — clears the draft, paste registry and undoStack exactly like submitValue() (without firing onSubmit), resets the undo image-reference observation and its paste cache, fires onUndoHistoryRetired(), then onChange('').
- `public retireDraftImageFromUndo(placeholder: string): void` — trims the placeholder occurrence from every undo snapshot whose raw text or stored paste body contains it, preserving the rest of the snapshot (including newer still-retained images) and clamping the snapshot cursor; the observation drops the placeholder.
- `public transformSnapshots(transform)` on the internal UndoStack — narrow primitive used only by the Editor method above; UndoStack is not exported from the package entry.
- UndoStack eviction integration: pushUndoSnapshot() consumes UndoStack.push() return value and removeUndoImageRefs() for the evicted oldest snapshot, keeping undoImagePlaceholders() exact after more than UNDO_STACK_LIMIT edits.

#### Dependency map

**Vendor internal**
- `UndoStack.transformSnapshots()` is called only by Editor.retireDraftImageFromUndo(); no vendored component or other caller consumes it.
- submitValue() keeps its exact observable input/submit contract: the same expanded submitted value, the same clear, onChange('') before onSubmit(value); the only addition is the pre-clear hook and its scoped release around that synchronous sequence.
- replaceTextUndoable() reuses the same install/prune step as setTextAndCursor() but adds the real edit semantics (snapshot + onChange); it does not introduce a second undo stack or a host-side edit ledger.
- The undo image-reference bookkeeping reads only the Editor's own snapshot containers; its bounded cache holds at most eight image-bearing paste bodies and never a full paste-body history.
- Audit note: The UndoStack method is an internal primitive; the Editor is the only caller. The observation and retirement methods operate on the Editor's own snapshots.

**Inheritance / structural**
- `TuiEditor extends Editor` (src/tui/interaction/tui-editor.ts) is the only host subclass and exposes the seams to the host through the structural SeatEditor adapter.
- No other fork subclass exists; a replacement/plugin editor that does not extend this Editor simply does not provide the seams, and the host gates the preview-removal control on their presence instead of extending the public plugin API.
- Audit note: The structural edge is the intended contract; the new methods are additive public members on the already-exported Editor class.

**Host**
- `src/tui-app.ts` wires `onBeforeSubmitClear` to the scoped bridge reservation and lets the fork's `finally` release it; Ctrl+Enter/plugin `submitDraft` acquires the same bridge around its own clear + synchronous dispatch. No host-side reservation array, in-flight counter, clear generation or accepted-settlement release exists.
- `src/tui-app.ts` registers the host editor as the Store's ONLY undo-lease owner and releases that owner on the real `onUndoHistoryRetired`; it reconciles the leases from `undoImagePlaceholders()` after host-editor mutations (onChange, the setTextAndCursor preview removal, and seat handoff). The Store never guesses the owner from the current seat.
- `DraftImageStore` calls the registered owner's `retireDraftImageFromUndo()` when the bounded undo-retention budget evicts a retained image, BEFORE dropping its bytes; submission pins and live expanded-draft occurrences are never evicted.
- A replacement editor without the undo-retirement seam keeps the preview display-only (no `x`); a seat switch never retires another editor's snapshots.
- Audit note: The host consumes the narrow seams; the fork owns no submission, retention or budget policy.

**Public / extension**
- The two new methods are additive public members of the vendored Editor class. The package entry (`src/index.ts`) already exports Editor; no new export, no entry-graph change and no generic UndoStack export is added.
- Third-party editors are not required to implement them; the host gates the preview-removal control on the structural capability instead of extending the public plugin API.
- Audit note: Additive only; no existing member is repurposed or removed.

**Behavioral coupling**
- The submit bridge is scoped to ONE synchronous Editor→app→business dispatch: acquired before the clear, released in the fork's (or host's) `finally` even when onSubmit throws; a throwing hook aborts before any clear and a double release is impossible.
- `onUndoHistoryRetired` fires exactly at a real undo-history retirement (after `undoStack.clear()`, before onChange('')), never for prompt recall or a programmatic setText.
- `replaceTextUndoable()` records one snapshot; Undo restores exactly the pre-edit document (including the removed image occurrence) and surviving paste entries keep their content; unchanged text records no extra undo step.
- `undoImagePlaceholders()` reports only canonical placeholders referenced by current snapshots (raw text or paste bodies); it is empty before any image-bearing snapshot, drops popped snapshots and retired placeholders, and ignores hand-edited/non-canonical text. Its paste cache is bounded and image-only.
- Ordinary typing, paste, undo and Enter-submit behavior is unchanged; the seams add no routing, submit or retention policy.
- Audit note: The seams answer the bridge and undo-retention lifetime questions only.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: submitValue reserves before the clear and releases after the synchronous dispatch; a throwing hook aborts before any clear; a throwing onSubmit still releases exactly once; onUndoHistoryRetired fires after the undo clear and before onChange (Enter + the host clear seam) and never for clearHistory/setText; replaceTextUndoable records one real edit (Undo restores the removed text, surviving paste entries keep their content, unchanged text records nothing); undoImagePlaceholders reports canonical raw-text and paste-body references, ignores hand-edited tokens, drops popped/retired placeholders, and its paste cache is bounded, image-only and recomputed on a miss.
- test/client/draft-image-preview-tui.vitest.ts: the app/store lifecycle (synchronous throwing submit releases the bridge, x→Undo→x lease idempotency, x immediately after insertion is undoable, successful Ctrl+S steer retires the history and cannot resurrect a consumed image, failed steer restores real bytes, bounded retention eviction through the owner, live-vs-retention classification, seat handoff, session switch, dispose).
- test/client/draft-image-submit-lifecycle.vitest.ts: the Editor→TuiApp→SubmissionController→bindSubmissionRuntime→preparePrompt→writer path for reserved images, Enter and accelerated submit, async writer rejection and deferred session-create failure (restore before release).
- packages/pi-tui/test/editor.test.ts: X064 1000-step eviction regression — evicting the oldest snapshot containing a draft image placeholder decrements undoImagePlaceholders() to empty.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/editor.ts
- packages/tui/src/undo-stack.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream Editor keeps submitValue()/undoStack private, has no pre-clear scoped reservation seam, no undo-history-retired notification, and no way to observe or trim image-referencing undo snapshots; upstream v1.12.0 #13059 evicts old undo snapshots without notifying Editor image-ref counts. The fork keeps its narrow seams and consumes the new push() eviction return value to release evicted draft-image references.

#### Retirement conditions

- Upstream exposes an equivalent public pre-clear hook whose returned release brackets the synchronous submit dispatch.
- And upstream exposes a real undo-history-retirement notification plus a narrow image-reference observation/trim seam (or the host no longer needs undo-driven image retention).

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Re-audited at v1.12.0: adopted upstream UNDO_STACK_LIMIT=1000 eviction return value into Editor.pushUndoSnapshot so X064 undoImagePlaceholders refs are decremented when the oldest snapshot is evicted; added the 1000-step eviction regression test. Existing submit-bridge/undo-history/visualLayout seams remain active.

### X065 — Public export of the Kitty placement metadata registrar

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `LOW`
- Files: `src/index.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host Kitty Graphics Core owns image ids, placements and retirement, and paints through its own a=p anchors. The vendored layout engine crops a kitty placement at the viewport edges and when scrolling into its middle, but it resolves that geometry through a private id-keyed table that only the fork own Image.render()/renderImage() could write. Without a public writer, every managed placement was invisible to the cropping pass: a Native image straddling a viewport boundary could overdraw the rows below it, and scrolling into its middle could not show the remaining part. The Owner explicitly authorized this one-line export (APPROVED_MINIMAL_FORK_EXPORT) after the regression was reproduced with a control comparison against the legacy Image; the internal algorithm, layout engine and image pipeline are deliberately untouched, and no reader is exported.

#### Changed surface

- `registerKittyImageMetadata(metadata: KittyImageMetadata): void` and `type KittyImageMetadata` are re-exported from the package index (no implementation change: the function and type already existed in `terminal-image.ts`).

#### Dependency map

**Vendor internal**
- `registerKittyImageMetadata()` writes only the private `kittyImageMetadata` map plus a monotonic `kittyTransmissionGeneration`; it performs no terminal IO and holds no other state.
- Its reader `getKittyImageMetadata()` stays unexported, so a consumer can register geometry but cannot read the table or forge another id row without knowing that id.
- The map is capped at 1000 entries (oldest evicted), so a long-lived registrar cannot grow it without bound.
- Audit note: The registrar is an existing internal primitive with a single private table; the export adds no state and no terminal IO.

**Inheritance / structural**
- No structural inheritance seam is touched: the export does not add fields, hooks or editor/extension surfaces.
- Audit note: No structural inheritance edge is affected; the export is a plain function/type re-export.

**Host**
- The only caller is `src/tui/graphics/native-image.ts` (`NativeKittyImage.render`), which registers its own placement geometry once per changed geometry key.
- `prepareKittyScreen()` in the alt screen begins to recognise the managed `a=p` rows through the same table; the host verified behaviour (scoped placement removal, Core-owned retirement) is unchanged.
- Audit note: The host is the only caller: NativeKittyImage registers its own placement geometry once per changed geometry key.

**Public / extension**
- The stable/advanced extension API is unchanged; `@xmoon76/dsh-pi-tui/extensions` does not re-export the registrar.
- It reaches third-party code only through the private `@xmoon76/pi-tui` bundle, exactly like the other terminal-image helpers.
- Audit note: Additive only: the extension entries do not re-export the registrar and no existing member is repurposed.

**Behavioral coupling**
- No behaviour changes unless a consumer calls the registrar: the export is a re-export of an existing function.
- A registered id changes only the layout engine cropping answer for that id placement row; nothing else reads the table.
- Audit note: The only observable change is that the layout cropping pass can now resolve a managed placement id; upload and retirement authority stay with the Core.

#### Guarding tests

- packages/pi-tui/test/terminal-image.test.ts: the existing registrar/reader round-trip and the metadata-driven crop assertions still pass unchanged (the export adds no behaviour).
- test/tui/kitty-native-protocol.vitest.ts: the managed anchor keeps its `c`/`r`/`i` controls, so the registered row and the painted row cannot disagree.
- test/integration/kitty-native-screen.vitest.ts: the managed placement on a real TuiMainScreen/TuiAltScreen keeps the Core as the only upload/retirement authority after registration.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/terminal-image.ts
- src/components/image.ts
- src/layout.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream keeps `registerKittyImageMetadata` module-private; the fork exports it so a host that owns the Kitty lifecycle can keep the layout cropping pass working for placements it creates itself.

#### Retirement conditions

- Upstream exposes a public seam that lets a consumer register or pass placement geometry for an id it owns, and the fork cropping pass consumes it.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Introduced for Image-7A PR1 after an external review proved the cropping regression by comparing the managed component against the legacy Image in the same module graph.

### X066 — Exception-safe TuiBase.teardown so a failing cleanup write cannot strand the terminal

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/tui.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

TuiBase.stop() ran its four teardown steps linearly: the screen hook (beforeTerminalStop), cursor restore, physical terminal release, then afterTerminalStop, which is where the alternate screen writes its ?1049l exit. A throwing hook aborted the rest, leaving the terminal in raw mode with the cursor hidden and the alternate screen active. That was latent upstream, but the host now has a real reachable trigger: the Kitty graphics facade deliberately throws when a cleanup write fails (Terminal.write is an offer, not an ACK), and the alternate screen emits its global image release from beforeTerminalStop. The Owner approved APPROVED_MINIMAL_FORK_STOP_HARDENING after the failure was reproduced with a real TuiAltScreen + the production facade: the error propagated and terminal.stop(), showCursor() and ?1049l were all skipped. The fix is confined to the shared stop lifecycle: every step is still attempted, the FIRST failure is rethrown so a later recovery failure cannot mask the cause, and a recovery-only failure is never reported as success. No host fallback escape writing, no second stop state machine, no change to the Kitty Core deletion policy.

#### Changed surface

- `TuiBase.stop()` executes each teardown step through a collecting `attempt()` and throws the first recorded failure after all steps ran. The normal-path order (beforeTerminalStop -> showCursor -> terminal.stop -> afterTerminalStop) is unchanged and no public member is added.

#### Dependency map

**Vendor internal**
- `beforeTerminalStop`/`afterTerminalStop` are the only hook seams; the change calls them in the same order and with the same options object.
- No other TuiBase member changes, and no terminal writes are added.
- Audit note: The hardening is local to stop(); it introduces no state and no ordering change on the success path.

**Inheritance / structural**
- Both screen subclasses override the hooks and inherit the new sequencing; the alternate screen still exits the alternate buffer from afterTerminalStop.
- Audit note: The structural contract (hook order, options identity) is preserved; only failure handling changed.

**Host**
- The host facade can now throw from a cleanup write without leaving the terminal unrestored; the host adds no fallback teardown of its own.
- Audit note: The host relies on the fork owning the teardown order; it does not duplicate it.

**Public / extension**
- No extension-visible surface changes: stop() keeps its signature and its error behaviour only becomes stricter (a previously masked failure now propagates).
- Audit note: Additive in robustness only; no member repurposed or removed.

**Behavioral coupling**
- Success path is byte-identical; the failure path performs the previously skipped steps and surfaces the first cause.
- Audit note: The only behavioural change is that teardown completes under failure.

#### Guarding tests

- packages/pi-tui/test/stop-exception-safety.test.ts: each step still runs when an earlier one throws, the first failure wins, a recovery-only failure is reported, and the success path keeps its order.
- test/integration/kitty-native-screen.vitest.ts: a real TuiAltScreen whose global cleanup write fails still calls showCursor/terminal.stop, still emits ?1049l, keeps the original error and leaves the Core ownership uncommitted (both preserveScreen modes); a normal main-screen stop is unaffected.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/tui.ts
- src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream stop() aborts on a throwing teardown step; the fork attempts every step and rethrows the first failure, so terminal restoration is best-effort even when a cleanup write fails.

#### Retirement conditions

- Upstream stop() attempts all teardown steps after a step throws and rethrows the first failure.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Introduced for Image-7A PR1 after an external review proved the terminal was left unrestored when the Kitty cleanup write failed.

### X067 — Preserve a clipped managed virtual Kitty placement anchor on the first visible placeholder row

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/layout.ts`, `src/terminal-image.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The host's tmux virtual image backend creates ONE Kitty virtual placement anchor on the image's first source row and paints the rest of the image as real U+10EEEE placeholder cells. Upstream layout.ts clips a box's source lines to the viewport before the alternate-screen writer (and therefore the host's KittyTerminalFacade) sees them. When the image first becomes visible with its first row already above the viewport, only the later placeholder rows reach the facade: no upload, no prototype and no pixels, and the visible cells are pure placeholder text. The Owner approved this bounded fork seam after a real TuiAltScreen + ScrollView reproduction showed zero a=t/a=p bytes on the first visible frame and after a public-API audit found no current-frame pre-write visibility seam. A host-owned zero-width provenance marker (a private APC carrying the already-allocated image/placement ids, emitted only after the Core handle exists) identifies the managed anchor. The layout keeps the EXACT existing anchor APC from a marker-bearing source line and prefixes it to the first actually visible placeholder row of the same image block only when the marker, the adjacent anchor and the placeholder row identity all agree; it invents no id, geometry, row or state. A foreign virtual image with no marker is never relocated, and every output path strips the marker before the real terminal. Native metadata cropping, the host Core/facade ownership, text/foreign protocols and the image ids all stay unchanged.

#### Changed surface

- `terminal-image.ts` adds stateless helpers: `getManagedKittyVirtualMarker(line)` parses the private marker at a source line start and returns its exact bytes plus the already-allocated image/placement ids; `getKittyVirtualPlacementAnchor(line)` parses only an exact `a=p,U=1,q=2` anchor with positive 1..297 i/p/c/r controls and returns the exact source APC substring; `isKittyVirtualPlaceholderLine()` and `matchesKittyVirtualPlaceholderIdentity()` are pure checks on real U+10EEEE cells and their existing id/placement colors. None touches the Native metadata table, capabilities or terminal IO.
- `layout.ts`'s `paintBox()` strips a valid marker from painted source lines, throws on a malformed marker or a marker/anchor id mismatch, and at most scans the 297 source lines immediately above a box's first visible row. It relocates only when the nearest preceding marker-bearing anchor has a block reaching the visible range and the first visible placeholder row's existing identity colors match the anchor. The original anchor line stays clipped; no anchor is emitted when the original anchor row is visible, the image is fully invisible, the row is foreign/unmarked, or the line already carries a Native image.
- The host `TmuxKittyImage` emits the marker only with a live Core handle; `KittyTerminalFacade` strips complete or split markers before every write (Main, Alt replay and cross-write holdback), and the marker never becomes a second ownership/registry authority.

#### Dependency map

**Vendor internal**
- The new helpers are pure string functions in `terminal-image.ts`; they add no mutable state, cache, timer or geometry model.
- `layout.ts` uses only its existing `box.lines`, `box.rect`, `box.clip`, `box.lineOffset` and visible row range; the source anchor sequence is reused byte-for-byte and no new placement is synthesized.
- The scan is bounded to 297 rows above the first visible source row (the host component's own maximum image-row count), so painting a viewport never scans the whole transcript or scrollback.
- Native metadata registration/`cropKittyImageLine` and the existing scroll recovery branch are not read or changed by the seam.
- Audit note: The seam observes the current layout frame's own source lines and clip; it keeps no cross-frame shadow state.

**Inheritance / structural**
- `Component` receives no new method or parameter; the component API and every subclass/override stay unchanged.
- `LayoutBox` gains no field; only `paintBox()`'s local processing changes.
- `TuiAltScreen`, `TuiMainScreen`, `TuiBase`, `ScrollView` and all other fork files are untouched.
- Audit note: No structural seam is added or repurposed; the existing layout source/clip facts remain authoritative.

**Host**
- The host `TmuxKittyImage` is the only producer of a marked anchor: it creates the marker from the same Core handle ids only after `register()` succeeded, and fallback/revoked/budget paths emit no marker.
- `KittyTerminalFacade` removes markers from the text stream (including a marker split across writes) before Kitty parsing; the marker is not a Kitty command and never reaches the terminal on Main, Alt replay or any other write path.
- The host `KittyTerminalFacade` still owns transmission insertion, admission, DCS wrapping and placement registration; the marker only authorizes the fork layout to move the existing anchor and grants no upload/delete/admission authority.
- No additional Core, residency ledger, image id or admission decision is created; the existing RFL-001/003 behavior is unaffected.
- Audit note: Host ownership and wire construction are unchanged; the fork only preserves the host's existing anchor across its own clipping.

**Public / extension**
- `src/index.ts` does not export either helper; the extension tiers and public component contract are unchanged.
- No public component method, option or event is added.
- Audit note: The helper is module-internal to the vendored package, consumed only by `layout.ts`.

**Behavioral coupling**
- Normal visible-anchor frames strip the marker and are otherwise byte-identical; the seam returns nothing when the anchor row is visible.
- A complete foreign virtual anchor+grid without the private marker is never relocated, even if it has valid U+10EEEE cells and the same control shape; a managed marker plus a mismatched anchor id fails fast.
- Clipped Native `a=T` images, text, OSC and non-placeholder rows are untouched; the moved APC is zero-width and horizontal clipping/visible width are unchanged.
- The relocation occurs in the current frame before the screen writer, never as a second-frame repair or a terminal-side PUA scan.
- Audit note: The only behavioural change is preserving an existing managed virtual anchor for the first visible frame.

#### Guarding tests

- packages/pi-tui/test/layout.test.ts: a marked clipped anchor is relocated once onto the first visible placeholder row with the exact bytes; a visible marked anchor is not duplicated and its marker is stripped; a complete unmarked foreign virtual image is never moved; a managed/foreign adjacent pair moves only the managed anchor; marker/anchor id mismatch and malformed markers fail fast; identity-color mismatch, bare anchors, fully invisible images and the 297-row boundary are covered.
- test/integration/kitty-tmux-screen.vitest.ts: a real TuiAltScreen + ScrollView first mounts the TmuxKittyImage while already mid-content; the first visible frame carries a=t before exactly one a=p,U=1 and real placeholder cells; Main first paint strips the marker through the facade; a complete foreign virtual image stays unrelocated; the marker never leaks across every split byte; the same image component's revoked fallback plus a queued retirement still writes.
- External E3 evidence (repo-external): the real-Screen first-middle path in a real Kitty 0.41.1 + tmux 3.5a window, with outer raw, stage offsets, a screenshot of pixels on the first visible frame and zero provenance-marker bytes in terminal/outer/pane streams.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/layout.ts
- src/terminal-image.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream layout clips the virtual placement anchor row with the rest of the box and has no current-frame visibility or provenance seam; the fork recognizes the host's private marker, keeps the exact anchor sequence and prefixes it to the first visible placeholder row of the same block only when the marker, anchor and cell identity agree, while unmarked foreign virtual images are untouched.

#### Retirement conditions

- Upstream layout preserves a managed Unicode-placeholder placement anchor across vertical clipping, or upstream exposes an equivalent current-frame pre-write visibility/placement seam that the host can consume without this divergence.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Introduced for Image-7B-A RFL-002 after the Owner authorized the bounded fork seam, then extended under the RFL-004 Owner ruling with a private provenance marker so foreign virtual images are never relocated. The real first-visible-middle reproduction had zero graphics bytes before the seam and shows pixels after it; the marker never reaches the terminal.

### X068 — Opt-in text selection inside an overlay's painted content rectangle

- Status: `ACTIVE`
- Category: `LOCAL_UX`
- Risk: `MEDIUM`
- Files: `src/tui.ts`, `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Upstream owns text selection only in the alternate screen's BACKGROUND viewport: TuiAltScreen keeps selectionAnchor/selectionFocus, paints them in applySelection(), reads painted rows through getSelectionSourceLine() and copies via copyTextToClipboard(), and a capturing overlay that does not consume a press is a hard modal barrier (the press clears the background selection and returns). The Delivered files browser is a capturing modal whose body is the user's file paths, descriptions and file-preview text, and the Owner requires selecting that text with drag, double-click and triple-click and copying it. A host-only implementation cannot reach those owners: the selection anchor/focus, the highlight painter, the word segmenter and the clipboard path all live inside TuiAltScreen, and the host must not add a second selection truth, its own terminal mouse listener, its own clipboard implementation or a widened modal that lets the transcript behind the frame be selected. The seam is therefore one optional OverlayOptions field plus a region latch inside the existing selection implementation; every overlay without the option keeps the upstream opaque-modal behavior byte-for-byte.

#### Changed surface

- OverlayOptions.textSelectionInsets?: { top, right, bottom, left } — opt-in: an unconsumed press inside the LAST PAINTED placement minus these chrome insets starts the alternate screen's existing text selection, clipped to that rectangle. Absent means the original opaque modal.
- TuiBase.overlayTextSelectionRegionAt(x, y): the topmost painted, still-visible overlay that opted in, resolved from renderedOverlayLayouts only, refused when either inner dimension is < 1.
- TuiBase.isOverlayTextSelectionRegionLive(region): the captured entry is still mounted and visible, its painted placement is identical, and no other visible overlay holds a higher focus order. The focus-order test is the pre-paint authority: a newer modal already owns the pointer in the window between its mount and the frame that draws it, so a release there must not copy a range it now covers.
- TuiAltScreen.overlaySelectionOrigin: a discardable latch (entry + half-open rect + placement) that bounds and revalidates the ONE existing selection range — never a second selection, list or cache.
- TuiAltScreen press/drag/release: an unconsumed opt-in press starts the gesture; while that gesture is active it owns the pointer (a drag outside the frame maps to the nearest region cell, and never reaches background components, the scrollbar, the jump-to-end label or the modal barrier); word/line granularity and the OSC 8 arming path are clipped or skipped.
- TuiAltScreen.applySelection() clips highlight rows and columns to the captured rectangle, and getOverlaySelectionText() copies exactly those painted cells with real spaces/indentation preserved (the transcript trimEnd/1-3-cell indent rule of X024 is NOT applied).
- Every lifecycle clear drops the latch: clearTextSelection() (resetTextSelection, host content/screen replacement), stop/start, focus-out, the scrollbar press, a stale region on any gesture event, and the render-time liveness check after overlays are re-composited.
- TuiAltScreen.resetTextSelection({ preserveClickHistory }) — the host repaint of an overlay's OWN content drops the range but keeps the multi-click window; without it the first click's own disclosure repaint would turn every double-click into two single clicks. The default (no options) still drops the click history exactly as upstream #9311 requires.
- Host: src/tui-app.ts routes the ONE Delivered files modal's mount, fullscreen remount and resize rebind through deliveredFilesOverlayOptions(); the panel repaint path and closeDeliveredFiles() call the alt screen's resetTextSelection().
- An unconsumed press/release inside an opted-in overlay's content rectangle is the modal's own selection gesture: it never calls the host's onCellPress/onCellClick background cell callbacks, and a same-cell single click clears the zero-width overlay selection latch/range through clearTextSelection().

#### Dependency map

**Vendor internal**
- The region readers live in TuiBase, which already owns overlayStack/renderedOverlayLayouts/isOverlayVisible, so the alternate screen reads painted overlay geometry without new public accessors or a second copy of the stack.
- handleSelectionMouseEvent keeps ONE protocol parser and ONE anchor/focus pair: overlay gestures reuse getSelectionPoint, getWordSelection, getLineSelection, getClickCount, updateSelectionFocus, updateSelectionAutoScroll, applySelection and copyTextToClipboard, and only add a clamp.
- withMouseDispatchContext isolation, the X018 press-time dispatch snapshot and the X018 click synthesis are unchanged; an overlay-origin gesture never synthesizes a component click into a background element.
- Audit note: All new state is one discardable field and one optional option field; no selection list, no durable cache, no new listener.

**Inheritance / structural**
- The predicates are protected members of TuiBase, so TuiMainScreen and TuiAltScreen inherit them without exposing overlay entries or options through a new public API.
- TuiMainScreen has no application-owned text selection, so the option is inert there (guarded by packages/pi-tui/test/overlay-options.test.ts).
- Audit note: OverlayStackEntry is exported as a TYPE only for the latch's identity field; it carries no runtime value and is not re-exported from the package entry.

**Host**
- src/tui-app.ts injects { top: 1, right: 2, bottom: 1, left: 2 } — the ResponsiveOverlayFrame's real chrome (1 border row each side; 2 columns = 1 border + 1 padding) — from ONE constant in src/tui/deliverables/overlay-size.ts, for the initial mount, the fullscreen remount and the resize rebind.
- No other host overlay (transcript search, model picker, task browser, settings, question/approval, plugin manager, history search) receives the option; the X058 viewportPassthrough box in particular keeps its own contract.
- The panel's requestRender callback (its own content changes) and closeDeliveredFiles() reset the screen selection, so a repaint or a close can never leave a highlight or copy text from the previous frame.
- Audit note: The option is a literal object and is inert on the main screen.

**Public / extension**
- OverlayOptions is a public fork type; the new field is optional and additive, so existing consumers compile and behave unchanged.
- The extension-facing TuiOverlayOptions surface is deliberately NOT widened: plugins cannot opt in.
- The root package's public entry does not re-export the new field, so the emitted declaration graph is unchanged.
- Audit note: Absent option = upstream behavior.

**Behavioral coupling**
- Opted-in overlay, unconsumed press inside the content rectangle: drag/release select and copy exactly the painted cells inside that rectangle; a drag outside it is clamped, and the transcript behind the modal is neither selectable nor copyable.
- A component that consumes the press (a footer button, a row's Details verb, the filter Input) keeps its gesture and its synthesized click; no selection starts.
- Double-click still selects a word (the fork's own segmenter, `/` and `-` kept as joiners) and triple-click the visible content row, both clipped to the rectangle.
- The selection dies on: overlay hide/close, a moved placement (resize, reflow, remount), a newer visible overlay above it, a screen swap, focus-out, stop, and a host content replacement.
- An overlay WITHOUT the option keeps the exact upstream block: an unconsumed press selects nothing, copies nothing and never touches the background.
- Audit note: Guarded by packages/pi-tui/test/tui-alt-screen.test.ts (X068 group) and the host deliverables-panel/fullscreen regressions.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: X068 — selects only the visible overlay text (content spaces preserved), keeps drag and copy inside the content rectangle, does not start a selection without the opt-in, lets a consuming component keep its press and click, selects a word on double-click and the row on triple-click, never copies the frame chrome or the covered background, drops the selection when a newer overlay covers it, drops it when the placement moves, clears it through resetTextSelection, paints the highlight only inside the rectangle, refuses a release that arrives before the covering frame is painted, retires a COMPLETED (already released) selection on focus-out, on stop and on hide-before-the-next-paint through the public read/copy sink while a completed background selection keeps its upstream behavior, and the preserveClickHistory repaint path keeps the multi-click window
- packages/pi-tui/test/overlay-options.test.ts: X068 — the option is optional, and it is inert on the regular main screen
- test/tui/delivered-files-panel.vitest.ts: a Files body press is unconsumed while every button press stays owned by the panel
- test/tui/deliverables.vitest.ts: the real application chain — the painted modal, a real SGR drag, the alternate screen's selection, the injected clipboard sink — copies the overlay's own text and never the transcript behind it
- packages/pi-tui/test/tui-alt-screen.test.ts: X068 — an unconsumed same-cell click in an opted-in overlay does not reach onCellPress/onCellClick and clears overlaySelectionOrigin; after the overlay closes a background click still reaches them

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/tui.ts
- src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream has no overlay-level text selection: a capturing overlay that does not consume a press is an opaque modal barrier and the alternate screen's selection can only address the background viewport. The fork adds one optional opt-in consulted only on the press that no component consumed, plus a region latch that clips the EXISTING selection and copy paths to the overlay's last-painted content rectangle. With the option absent, every pointer, selection, click and copy path is unchanged.

#### Retirement conditions

- Retire when upstream exposes an equivalent way to select and copy text inside an overlay's painted content rectangle (or the Delivered files browser stops needing pointer text selection), then run the X068 fork group and the host deliverables regressions.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Owner-authorized necessary fork support for Delivered files PR B (overlay text selection). Confirmed against the pinned v1.1.0 tree that no existing OverlayOptions field or public member can select overlay content, whereas the selection anchor/focus, highlight painter, word segmenter, painted-row reader and clipboard path all live inside TuiAltScreen. 2026-12-25 batch 09: added the modal pointer isolation guard for host cell callbacks and the zero-width overlay click latch.

### X069 — Tern PiTui terminal capability detection

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `LOW`
- Files: `src/terminal-image.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The Tern terminal pane speaks the Kitty graphics protocol, but upstream v1.1.0 has no TERM_PROGRAM=tern branch in its ONE capability detector. Classifying Tern only at the host layer would split the answer: the main screen and TuiApp would paint managed Kitty images while TuiAltScreen's own imageProtocol (read from getCapabilities().images) stayed null/iterm2, so alt-screen image redraw/clear policy would have no protocol. The host cannot fix this through the existing public surface because getCapabilities() is process-wide and TuiAltScreen reads it directly; the minimal correct owner is the fork's existing terminal-capability branch.

#### Changed surface

- detectCapabilitiesFromEnvironment: TERM_PROGRAM=tern joins the existing known Kitty-capable terminal branch and returns { images: 'kitty', trueColor: true, hyperlinks: true }.
- The branch stays after the existing tmux, screen and Herdr pre-emptions, so those transport/forwarding rules are unchanged and Tern cannot reopen images through them.
- PI_IMAGE_PROTOCOL=none/0 still removes images and PI_IMAGE_PROTOCOL=iterm2 still overrides the detected protocol; getCapabilities() caching and setCapabilityOverrides are untouched.

#### Dependency map

**Vendor internal**
- detectCapabilitiesFromEnvironment is the single capability map consumed by detectCapabilities()/getCapabilities(); the change adds one terminal identity branch and no second cache or override path.
- The existing KITTY_WINDOW_ID/kitty branch is reused, so the returned capability object keeps the same shape and all downstream readers are unchanged.
- Audit note: No new state, no new export and no new detection subsystem.

**Inheritance / structural**
- TuiAltScreen.beforeTerminalStart assigns imageProtocol from getCapabilities().images; the shared detector is what keeps the main screen, alternate screen and host on one Tern answer.
- TuiMainScreen receives the same process-wide capability indirectly through the managed factory and components.
- Audit note: The fix deliberately lives in the shared detector rather than a host-side setCapabilities call so no screen sees a divergent value.

**Host**
- src/tui/graphics/native-image.ts admits the Direct Native path only when getCapabilities().images === 'kitty'; the Tern PiTui fallback uses the same managed Core/Facade path.
- src/tui/graphics/image-capability.ts falls back to getCapabilities().images only when no managed graphics handle exists; Tern's answer flows through unchanged.
- The TSP renderer path is owned by renderer selection and does not read this capability while the SDK session owns the tty, so the two Tern paths stay mutually exclusive.
- Audit note: No host import, API or behavior is introduced by this fork record; the host consumes the existing capability answer.

**Public / extension**
- No public entry or extension type changes: TerminalCapabilities and getCapabilities() keep their existing shape.
- Audit note: Additive detection only.

**Behavioral coupling**
- TERM_PROGRAM=tern outside tmux/screen/Herdr detects images:'kitty' with truecolor and hyperlinks.
- TMUX or a tmux*/screen* TERM still returns images:null before the Tern branch.
- PI_IMAGE_PROTOCOL=none/0 returns images:null for Tern; PI_IMAGE_PROTOCOL=iterm2 returns images:'iterm2'.
- Audit note: Guarded by packages/pi-tui/test/terminal-image.test.ts (X069 group).

#### Guarding tests

- packages/pi-tui/test/terminal-image.test.ts: X069 — TERM_PROGRAM=tern detects { images: 'kitty', trueColor: true, hyperlinks: true }, tmux/screen do not reopen Tern images, and PI_IMAGE_PROTOCOL none/0/iterm2 stays authoritative.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/terminal-image.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.1.0 classifies Kitty, Ghostty, WezTerm and Warp as Kitty-capable but has no TERM_PROGRAM=tern branch, so a Tern PiTui fallback would detect images:null. The fork adds exactly one identity branch after the existing tmux/screen/Herdr pre-emptions, producing the same capability object as the other known Kitty terminals; all other detection rules and overrides are unchanged.

#### Retirement conditions

- Retire when upstream detects TERM_PROGRAM=tern as a Kitty-capable terminal (or exposes an equivalent capability source), then run the X069 guarding test and the host Tern PiTui fallback regressions.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Owner-approved Image-7C protocol-capability unification: Tern PiTui needs the fork's single capability owner to report Kitty because the alternate screen reads getCapabilities().images directly. Confirmed against the pinned v1.1.0 tree that no existing branch matches TERM_PROGRAM=tern and that a host-only override would split the main/alt capability answer.

### X070 — Alt Screen per-instance image protocol override for managed Native Kitty

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Image-7C admits a managed Native Kitty handle for a Zellij pane when its live a=q answer is OK, even when the fork's static getCapabilities().images is null or iterm2. TuiAltScreen latches getCapabilities().images at beforeTerminalStart() and uses that single field for its differential image cleanup and stop release. With a null static value it never emits the required placement delete; with iterm2 it uses the whole-screen 2J branch. Both paths would leave a managed Kitty placement behind after an image is removed or moved in fullscreen. The host cannot correct this through the existing public surface without mutating the process-wide capability cache, which would affect unrelated consumers; the fork's Alt Screen owns the protocol latch, so the minimal correct seam is one optional per-instance override.

#### Changed surface

- TuiAltScreenOptions.imageProtocolOverride?: ImageProtocol — optional per-instance protocol selection.
- TuiAltScreen.beforeTerminalStart() uses imageProtocolOverride when supplied, otherwise the existing getCapabilities().images answer; the global capability cache is never mutated.
- AltScreen never mutates the process-wide capability cache; Direct iTerm2 remains available through the X080 fork contract.
- No option means the existing per-instance protocol behavior remains; tmux virtual and legacy protocol paths keep their own selection.

#### Dependency map

**Vendor internal**
- imageProtocol is a private TuiAltScreen field read by doRender's differential clear/redraw branch and beforeTerminalStop's deleteKittyImages(); it is set once in beforeTerminalStart(). The override changes only that assignment.
- uploadedKittyImages and prepareKittyScreen remain the same single image-placement cache; no second protocol state is introduced.
- Audit note: One readonly option field plus the existing latch assignment; no new render or deletion path.

**Inheritance / structural**
- TuiBase.start() calls beforeTerminalStart() synchronously before installing the terminal input listener, so the override is latched before any render or input can refer to it.
- TuiMainScreen has no imageProtocol latch and is unaffected.
- Audit note: The option is inert on every non-Alt screen and absent from TuiMainScreen.

**Host**
- src/tui-app.ts passes imageProtocolOverride: this.altScreenImageProtocol to the fullscreen transcript Alt screen, the Job workspace Alt screen and the Settings/Image workspace lease Alt screen.
- altScreenImageProtocol returns 'kitty' only when the one managed graphics handle is mode 'native' (Direct or Zellij, including a pending Zellij admission); it returns undefined for tmux-virtual and no-graphics terminals.
- Whether managed pixels may actually be painted remains graphics.canPaint(); the option only selects the Alt clear/redraw/release strategy.
- Audit note: The host passes a literal protocol value from its single managed graphics owner; it never mutates getCapabilities().

**Public / extension**
- TuiAltScreenOptions is a public fork type; the new field is optional and additive, so existing consumers compile and behave unchanged.
- No new class, export or extension-facing surface is added, and the root entry does not re-export the option.
- Audit note: Absent option = existing behavior.

**Behavioral coupling**
- With imageProtocolOverride kitty, an image-anchor change uses the Kitty placement-delete path and Alt stop releases the managed ids; no 2J branch or global delete reaches the physical terminal.
- Without the option, imageProtocol is latched from the process-wide capability snapshot; the option never mutates that snapshot.
- Direct iTerm2 capability lifetime and OSC 1337 emission are owned by X080.
- Audit note: Guarded by packages/pi-tui/test/tui-alt-screen.test.ts (X070 group), the host Zellij delayed-OK integration cases and X080 wire tests.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: X070 — a kitty instance override emits Kitty placement cleanup while the process capability remains unchanged; no override keeps the static capability behavior.
- test/integration/kitty-zellij-screen.vitest.ts: a delayed Zellij OK with fork images null/iterm2 enters Alt first, then paints; Alt image removal emits an own-id placement delete, Alt stop releases the own id, no global delete/2J/foreign id is emitted, repeated Main↔Alt entries stay managed, and a denied live query stays payload-free.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/tui-alt-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream TuiAltScreen always derives imageProtocol from the process-wide getCapabilities().images snapshot and has no per-instance protocol option. The fork adds one optional readonly override used only for the instance clear/redraw/release strategy; the global capability cache is never mutated.

#### Retirement conditions

- Retire when upstream exposes an equivalent per-instance image protocol option or a managed-graphics protocol seam on TuiAltScreen, then run the X070 fork group and the host Zellij delayed-OK integration cases.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Owner-approved RFL-001 scope extension after a real Alt ghost-placement defect: Zellij live OK can exceed the static fork capability, so the Alt screen needs an instance-level protocol value from the one managed graphics handle. Direct iTerm2 capability lifetime was subsequently moved into X080.

### X071 — Passive DA1 SIXEL observation exposed to the host capability candidate

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/terminal.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Windows Terminal advertises SIXEL only through the SIXEL attribute (4) of its primary DA1 reply: the XTSMGRAPHICS query went unanswered in nine attempts. ProcessTerminal already parses that reply, and while a Kitty keyboard-negotiation DA is owed it CONSUMES the reply inside handleKeyboardProtocolNegotiationSequence() before any input listener can see it; when no reply is owed it forwards the sequence to the editor instead. A host-only seam therefore cannot observe the capability reliably: it would miss every owed reply, would have to add a second stdin parser, and would still race the downstream TUI color-query sentinel. The minimal correct seam is one passive observer on the fork's existing parse boundary, which adds no query and changes no consumption rule.

#### Changed surface

- Terminal.onSixelSupport?(listener: (supported: boolean) => void): () => void - optional passive observation; returns an idempotent unsubscribe.
- ProcessTerminal observes a COMPLETE primary DA1 before handleKeyboardProtocolNegotiationSequence() may consume it, and reports true only when a whole `4` parameter token is present.
- The observer store is per instance and the last answer is retained across stop()/start() because it belongs to the physical terminal; a new instance starts unknown again.
- No DA1 query, CSI 16t query or XTSMGRAPHICS probe is added; keyboard negotiation, program status and the TUI color sentinel keep their existing ownership and ordering.
- Other Terminal implementations simply omit the optional method, so their behavior is unchanged.

#### Dependency map

**Vendor internal**
- readKeyboardProtocolNegotiationSequence() already reassembles fragmented DA1 and returns the full sequence; the observer reuses that result instead of adding parser state.
- pendingKeyboardProtocolDeviceAttributes, keyboardProtocolPushed and programStatusQueryPending keep their existing decrement/clear rules; the observation runs before, and never replaces, the sentinel accounting.
- The sixel observer set and the last observed answer are the only new private state; no DA1 text is cached and no replay buffer is introduced.
- Audit note: One optional interface member plus two private fields and a pure parameter-token check.

**Inheritance / structural**
- Terminal is an interface, and the new member is optional, so TestTerminal and every structural fake stay type-compatible without changes.
- TuiBase and the screen implementations never call the hook; only the host capability candidate does.
- Audit note: The hook is inert unless a caller subscribes.

**Host**
- src/tui/graphics/sixel-capability.ts: createDirectSixelCapability() subscribes and derives pending/admitted/denied; it is the only consumer in I8-1.
- No product media consumer, screen, transcript or extension reads the hook in this stage; effectiveImageProtocol() and getCapabilities().images are untouched.
- Audit note: The host keeps a single observation fact and derives the verdict from it; there is no second mutable capability flag.

**Public / extension**
- The package already exports the Terminal type, so no new entry point or export list changes.
- Adding an optional member is additive for third-party implementers; existing implementations remain valid.
- Audit note: Additive optional member only; no extension API semantics change.

**Behavioral coupling**
- With no subscriber the runtime behavior is byte-for-byte unchanged: the same DA1 is consumed or forwarded by the same owner.
- A subscriber receives one notification per CHANGED answer; a repeated identical DA1 does not notify again, so a keyboard fallback cannot double-fire.
- stop() publishes nothing new because no stdin listener exists while stopped; the retained answer is only replayed synchronously to a later subscriber of the same physical terminal.
- Audit note: Observation only: it never selects a protocol, writes bytes, or issues a query.

#### Guarding tests

- packages/pi-tui/test/terminal.test.ts: X071 - the DA1 the keyboard sentinel consumes still yields exactly one positive observation; 14/42 without a whole 4 token is negative; a late subscriber receives the known answer; a repeated answer does not notify twice; stop()/start() keeps one physical-terminal fact; unsubscribe is idempotent; CSI 16t, OSC 11 and plain keys never change the observation; a fragmented DA1 is reassembled into one observation and never leaks to the editor.
- test/tui/sixel-capability.vitest.ts: the real ProcessTerminal DA1 stream drives createDirectSixelCapability through the production hook (positive, negative, and no-reply), and static denials (PI_IMAGE_PROTOCOL none/0, explicit legacy, detected legacy, tmux/Zellij/Screen/Herdr) attach no observer.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/terminal.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream ProcessTerminal parses the primary DA1 solely to settle the Kitty keyboard-negotiation sentinel and forwards unclaimed replies to the input handler; it exposes no capability observation. The fork adds one optional passive observer plus the retention of the last answer for the physical terminal. The sentinel accounting, forwarding behavior, fragment timeout and stop/start rules are unchanged.

#### Retirement conditions

- Retire when upstream exposes an equivalent passive terminal-capability observation on the DA1 parse boundary, or when the Direct SIXEL capability path is removed and no host consumer reads the hook.
- Retirement must re-run the X071 fork group in packages/pi-tui/test/terminal.test.ts and the production-path cases in test/tui/sixel-capability.vitest.ts.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Image-8 I8-1A: the WT/WSL evidence rounds established DA1 attribute 4 as the only reliable SIXEL positive, and a controlled runtime probe on the production ProcessTerminal confirmed that an owed keyboard DA consumes ANY primary DA1 before the host input callback. Confirmed against the pinned v1.1.0 tree that upstream has no observation seam and that a host-only listener cannot see consumed replies.

### X072 — Shared trusted SIXEL screen port and the ONE real cell-reply observation

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/terminal-image.ts`, `src/tui.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A SIXEL DCS is a device command, not cell content: a Screen that normalizes, truncates or composites it corrupts the command, and a Screen that parses arbitrary DCS text would let any tool result paint pixels. The fork's physical Screen therefore needs one narrow trust seam that answers only two questions - is this EXACT string a raster the Client owner really encoded, and how tall is it - plus the bounded re-encode request for a visible crop. The host cannot supply this through the existing public surface: the Screen owns line normalization, the image-line test, overlay compositing and the per-row erase, so a host-only shim would either duplicate those passes or write raw bytes past the Screen. The same owner also needs the screen's real `CSI 6;h;w t` answer, and the fork already has the ONE parser for it; a second host parser would race that parser and the editor input chain.

#### Changed surface

- src/terminal-image.ts: adds the SixelScreenFootprint and SixelScreenPort STRUCTURAL types (footprint(line), crop(line, cropTopRows, visibleRows)) and, for the visible-frame residency contract, SixelCandidateInfo / SixelVisibleCandidate / SixelFrameRaster plus candidate(line) (an exact inert-marker lookup), reconcileVisible(screen, demands) (grants the final layout's visible occurrences within the fixed budget, bottom-up), materialize(line, cropTopRows, visibleRows) (the ONLY token->DCS exit; never starts work) and framePainted(screen, retained) (release after a real write, then task the single lane). The legacy `getCapabilities().images` type, Image and renderImage()/isImageLine() keep their existing behaviour and are NOT an arbitrary-DCS allowlist.
- src/tui.ts: TuiBase takes an optional fourth constructor argument sixelScreen?: SixelScreenPort; protected isRenderableImageLine()/sixelFootprint() recognise a registered raster; the existing isImageLine checks in applyLineResets and the overlay compositor use it so a DCS is never normalized, sliced or overwritten.
- src/tui.ts: TuiBase.onCellSizeObserved(listener) exposes the reply its existing consumeCellSizeResponse() already parsed, and queryCellSizeForSixel() issues `CSI 16t` only after start(). No second parser, no new query type, no change to the startup probe.
- src/tui.ts: overlayPaintedLineRange()/linesCoveredByOverlay() expose the placements the compositor already computed, so a screen can withhold a raster whose rows an overlay paints.
- Every screen without a port (kitty, iTerm2, no-image terminals, every structural test fake) keeps byte-for-byte upstream behaviour.
- src/tui.ts: isRenderableImageLine() and compositeLineAt() also recognise an EXACT candidate marker, so a marker is never normalized/sliced/composited as text and an overlay yields the block; the alt screen's afterTerminalStop() projects a candidate line to its safe fallback before replaying. (X072)

#### Dependency map

**Vendor internal**
- consumeCellSizeResponse() remains the only `CSI 6;h;w t` parser and the only setCellDimensions() caller; the observers are notified from inside it, after the existing invalidate()/requestRender().
- applyLineResets and compositeLineAt keep their existing order and output for every non-SIXEL line; only the image-line predicate widened.
- renderedOverlayLayouts and the workingHeight - termHeight origin stay the compositor's own; the new helpers read them and never recompute a placement.
- Audit note: One optional constructor argument, two trust predicates, one cell observer set and two read-only placement helpers.

**Inheritance / structural**
- The port is an interface with two methods, so a structural fake satisfies it and no class must be extended.
- TuiMainScreen's new constructor forwards the port to super() with the same optional semantics; TuiAltScreen reads it from TuiAltScreenOptions.
- Both screen subclasses keep their existing public surfaces; no method was renamed or removed.
- Audit note: Additive optional construction only; every existing subclass and fake compiles unchanged.

**Host**
- src/tui/graphics/sixel-image.ts creates the ONE port per app (the exact-string registry) and the readiness projection that calls queryCellSizeForSixel()/onCellSizeObserved(); TuiApp binds the active screen on every screen start and resize.
- DirectSixelScreenPort is derived from ConstructorParameters<typeof TuiMainScreen>[3], so the host holds the fork's type instead of a second declaration.
- src/tui/graphics/sixel-capability.ts keeps the DA1 verdict; the fork only ever observes, it never selects a protocol.
- Audit note: The host is the only port implementation and the only consumer of the cell observation.

**Public / extension**
- Nothing is added to the package root export list; the port types are internal to the package and reachable only through the screen constructor signature the host already imports.
- Third-party extension surfaces are unaffected: they cannot obtain a port and therefore cannot promote a DCS.
- Audit note: No new public entry point and no new exported name at the package root.

**Behavioral coupling**
- Without a port, isRenderableImageLine() is exactly isImageLine() and the screens behave as before; the fork suite proves this.
- With a port, an unregistered DCS stays ordinary text through the normal normalization/truncation path, so untrusted terminal output can never become a device command.
- A cell reply reaches every observer once per parsed reply; whether an identical value is a new fact is the consumer's projection, so the startup probe and a repeated reply cannot loop.
- Audit note: Trust widening is limited to one exact-string lookup; no syntax-based DCS acceptance exists.

#### Guarding tests

- packages/pi-tui/test/tui-cell-size-input.test.ts: X072 - queryCellSizeForSixel() sends nothing before start() and exactly one `CSI 16t` after it; the real `CSI 6;40;20t` reply reaches an observer once with the parsed value; unsubscribe stops delivery; the single parser still updates getCellDimensions().
- packages/pi-tui/test/tui-sixel-main.test.ts: an unregistered DCS is never treated as an image (the fallback/overlay cases), and a registered one is never normalized.
- test/client/sixel-image.vitest.ts: the registry answers only exact encoded strings; an unrelated well-formed DCS is refused.
- test/client/sixel-image.vitest.ts: a candidate is a per-occurrence identity bound BEFORE any encode; a forged token-like text is never a candidate (per-owner nonce); a frame that demands only the 17th occurrence releases the sixteen off-screen records and paints it; seventeen visible blocks keep the hard budget with the newest winning; a released occurrence's ready crop record is unregistered too (registry returns to baseline).
- test/integration/sixel-direct-screen.vitest.ts: exiting fullscreen replays the fallback text, never the internal marker; 24 distinct images through the real app chain.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/terminal-image.ts
- src/tui.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream pi-tui has no physical-Screen image trust contract: isImageLine() recognises Kitty/iTerm2 syntax only, TuiBase has no cell-size observation and no per-screen image port. The fork adds one optional structural port, one image-line predicate built on it, and one observer of the reply its existing parser already produces. Upstream's syntax-only recognition, normalization, overlay compositing and cell-size parsing rules are unchanged.

#### Retirement conditions

- Retire when upstream exposes a physical-Screen hook that distinguishes an owner-encoded raster from untrusted text, or when the Direct SIXEL product path is removed.
- Retirement must re-run the X072 case in packages/pi-tui/test/tui-cell-size-input.test.ts plus the sixel cases of tui-sixel-main.test.ts and test/client/sixel-image.vitest.ts.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Image-8 I8-2A: the WT/WSL clear matrix proved an anchor-only `CSI 2K` leaves pixels and a full-footprint per-row clear removes them, so only the Screen can erase a raster; and the same evidence showed a sliced DCS corrupts the command. Confirmed against the pinned v1.1.0 tree that upstream has neither a trust port nor a cell observation seam.

### X073 — Main Screen physical footprint diff, erase and deferred raster paint

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/tui-main-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A SIXEL block is ONE command whose pixels cover every row of its footprint. TuiMainScreen's differential renderer only knew Kitty placements: it expanded a changed range to the anchor's reserved rows and cleared the anchor line, which is exactly the clear the WT/WSL matrix proved insufficient (an anchor-only `CSI 2K` leaves the raster visible). It also wrote the image command inline, so a body row or a replacement text row written later in the same frame cut the picture. Only the Screen owns the per-row erase and the paint order, so this cannot be corrected from the host.

#### Changed surface

- TuiMainScreen gains an explicit constructor(terminal, showHardwareCursor?, logDirectory?, sixelScreen?) that only forwards to super(); its default behaviour is unchanged.
- Per-line declared image rows are now cached for the PREVIOUS frame too (previousLineImageRows/previousLineSixelRows), so a raster whose component was disposed is still erased with its real old height.
- getImageReservedRows() treats a trusted SIXEL footprint as exact (the encoder reserved those rows) instead of scanning blank body rows, which an overlay or a replacement text row would collapse.
- expandChangedRangeForImages() expands to the union of the old and new footprints for both Kitty and SIXEL blocks.
- In the incremental path every trusted SIXEL anchor is DEFERRED: all text rows (with their `CSI 2K`) are written first, then each anchor is positioned from the clamped top margin (`CSI 999A` + bounded `CSI nB`), wrapped in DECSC/DECRC, and the frame cursor is restored to the last rendered row. A DCS whose post-command cursor is terminal-defined is therefore never assumed to leave the cursor at zero.
- A block whose footprint would not fit inside the painted viewport keeps the existing full-redraw fallback; the first render, width/height changes and clearOnShrink keep the existing `2J`/`H`/`3J` contract.
- An overlay that paints ANY row of a block withholds that block's DCS for the frame (the identity row above it stays); the block returns as soon as the overlay is gone.
- TuiMainScreen projects candidate markers after the final viewport is known: projectSixelCandidates() turns each visible marker into the granted DCS (or its own fallback), preserves the previous physical line for a row above the viewport only while that line's raster is STILL in the trust table (a released record is never replayed by a later full render), and commitSixelFrame() reports the physical raster set (emitted DCS plus diff-kept old pixels) after every real write, using the same viewport top as the projection. A no-write frame keeps the previous set; getImageReservedRows()/declaredImageRows() accept a candidate's layoutRows before the raster exists.

#### Dependency map

**Vendor internal**
- BoundedTerminalWriter still streams the frame in 1 MiB chunks; the deferred anchors are appended to the SAME writer, so chunking cannot reorder them.
- positionHardwareCursor(), captureRenderState()/restoreRenderState() and the scrollback/viewport bookkeeping are unchanged; restoreRenderState() blanks a trusted anchor exactly like a Kitty line.
- deleteChangedKittyImages() keeps its Kitty-id ownership and never touches a SIXEL raster.
- Audit note: One optional constructor argument, two per-frame row caches and one deferred paint phase.

**Inheritance / structural**
- TuiMainScreen still extends TuiBase and implements TUI; the port arrives through the base constructor.
- A screen constructed without a port takes the identical upstream code path (the deferred list stays empty).
- Audit note: Additive optional construction; no base class signature change is required for other subclasses (the base argument is optional).

**Host**
- TuiApp constructs the main screen with the DirectSixelGraphics port only in SIXEL mode, and both the media consumers and the screen share the owner's single registry.
- The host owns the encoder and the readiness projection; the screen owns only the erase and paint order.
- Audit note: The host never writes a DCS past the screen.

**Public / extension**
- No exported name changes: the constructor is the same class, with one additional optional parameter.
- Extensions cannot obtain the port, so they cannot make the screen paint their bytes.
- Audit note: No new public entry point.

**Behavioral coupling**
- A text-only frame emits no SIXEL control and no anchor positioning.
- A frame that makes a raster ready writes every text row first and the raster last, with the old footprint cleared before any text lands on it.
- An unchanged block is not repainted; a removed block has every old footprint row erased.
- A width change still emits exactly one `2J`+`H`+`3J` full redraw.
- Audit note: The erase order matches the WT clear matrix (full-footprint per-row `CSI 2K`, verified TESTED_PASS).

#### Guarding tests

- packages/pi-tui/test/tui-sixel-main.test.ts: X073 - the first frame reserves the whole block and writes ONE DCS wrapped in DECSC/DECRC; a replaced block clears every old footprint row and repaints no raster; the frame that makes a raster ready writes the trailing text change BEFORE the raster and nothing clears a covered row afterwards; a text-only frame emits no SIXEL control; an overlay over any block row withholds it and the block returns when the overlay is gone; a width change keeps the `2J`+`H`+`3J` contract.
- packages/pi-tui/test/tui-render.test.ts, tui-render-cache.test.ts and the rest of the fork suite: the unchanged upstream cases stay green without a port.
- packages/pi-tui/test/tui-sixel-main.test.ts: X073 three-frame case — a diff frame that paints a raster keeps the EXACT per-line footprint cache (the old-block expansion after a later frame cannot fall back to the blank-body scan), and the frame that replaces the block clears all three old rows.
- packages/pi-tui/test/tui-sixel-main.test.ts: 24 candidate blocks, only the visible tail materializes; appending content emits no CSI 2J/3J; a later full render of an above-viewport block whose record was released writes its fallback, never the stale DCS.
- packages/pi-tui/test/tui-sixel-main.test.ts: 24 candidate blocks, only the visible tail materializes; appending content emits no CSI 2J/3J; a later full render of an above-viewport block whose record was released writes its fallback, never the stale DCS. Candidate-mode port fixtures join the existing DCS trust fixtures.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/tui-main-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream TuiMainScreen's differential renderer knows only Kitty/iTerm2 image lines: it expands a changed range by the placement's declared rows, clears the anchor with `CSI 2K` and writes the image command inline. The fork additionally treats a registered SIXEL footprint as an exact block, clears every covered row, defers the command until after every text write, positions it from the clamped top margin, restores the cursor with DECSC/DECRC and withholds a covered block. All Kitty/iTerm2 behaviour, the full-redraw contract and the scrollback rules are unchanged.

#### Retirement conditions

- Retire when upstream provides a Screen-level image block contract (declared footprint plus guaranteed full-footprint erase and paint-last ordering) usable by a non-Kitty raster, or when the Direct SIXEL product path is removed.
- Retirement must re-run the X073 group in packages/pi-tui/test/tui-sixel-main.test.ts and the WT+WSL clear/erase evidence.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Image-8 I8-2A: the WT clear matrix's CLR01/CLR02 pair proved an anchor-only clear leaves pixels while a full-footprint per-row `CSI 2K` removes them, and CLR05 proved shrinking a raster leaves the old pixels. Confirmed against the pinned v1.1.0 tree that the main screen has no such contract.

### X074 — Alt Screen and layout trusted raster crop, paint order and erase

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `HIGH`
- Files: `src/tui-alt-screen.ts`, `src/layout.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The alternate screen's layout engine paints into a clipped viewport and its own differential renderer clears changed rows. A SIXEL raster cannot be handled like text or like a Kitty placement there: clipping the DCS string paints pixels outside the box, relocating an unclipped command paints above it, and a write on any covered row destroys the picture. The visible part must therefore be RE-ENCODED from the same source at the same scale, the command must be written after every text/border/overlay/scrollbar write, and the old footprint must be erased row by row. Only the fork owns the layout clip and the alt-screen write order.

#### Changed surface

- renderLayoutFrame(root, width, height, requestRender, sixelScreen?) threads the optional port through LayoutContext; the default path is unchanged.
- paintBox paints a trusted anchor only in a full-width box at x=0 whose clip still contains its visible part; a bottom-clipped block asks the port for cropTopRows=0, a bottom-clipped anchor above scrollTop asks for the real top crop, and an unknown box shape paints no pixels at all (a DCS is never composited as text).
- The upward anchor search is bounded to 12 image body rows and stops at the first non-empty or foreign line, so a viewport scroll never scans the whole transcript.
- paintScrollbar consults the port's exact footprint columns for the row's trusted anchor: when the raster does not reach the reserved scrollbar column the intact DCS stays and only that anchor row has no bar glyph; a real horizontal overlap still blanks the anchor and lets the reserved column win, never compositing or cutting the command.
- TuiAltScreenOptions gains sixelScreen?: SixelScreenPort and its imageProtocol/imageProtocolOverride widen to ImageProtocol | 'sixel'; the global ImageProtocol type is untouched.
- TuiAltScreen.doRender computes the frame's per-anchor footprint heights, erases every old and new covered row with `CSI 2K`, writes all text first and ONE DCS per visible uncovered block last at its own absolute row; a changed row inside a block forces the whole block to be cleared and repainted.
- A block an overlay paints over is withheld for the frame; afterTerminalStop() projects a trusted anchor to an empty line so leaving the alt screen never replays a DCS into the main screen's restored history.
- The alternate screen's own search index is built with every trusted anchor row emptied (row count and indices preserved), so a DCS substring can never match and a reveal can never target a row that shows no text; the highlight pass skips the same rows.
- LayoutFrame.sixelDemands carries the final layout's visible candidates (including a bottom-clipped block and an anchor that scrolled above scrollTop); paintBox materializes each candidate through the port's single token->DCS exit and paints its fallback when nothing is granted; TuiAltScreen reconciles once after the final layout (at most one recompose), reconciles again with the demands that survived overlay/scrollbar suppression, and commitSixelFrame() reports the physical raster set after the write, with emitted=false for a diff-kept row and the actual repaint flag for a cleared block.

#### Dependency map

**Vendor internal**
- renderCached/measureHeight/measureWidth and the LayoutBox clip computation are unchanged; the port is one extra context field.
- cropKittyImageLine/getKittyImageMetadata and the managed virtual-placement relocation keep their own branches, untouched.
- The alt screen's existing WezTerm Kitty re-draw path and the iTerm2 whole-screen branch keep their conditions (`imageProtocol === 'kitty'` / `'iterm2'`), so a SIXEL instance never enters either.
- Audit note: One optional option/parameter, one per-frame row array and one paint phase.

**Inheritance / structural**
- TuiAltScreen passes options.sixelScreen to the base constructor; a screen created without it behaves exactly as upstream.
- The widened per-instance protocol type is local to the option and field; ImageProtocol itself keeps its two values.
- Audit note: Additive optional option and parameter; no method signature removal.

**Host**
- TuiApp passes the same DirectSixelGraphics port to the main screen and to every alternate screen it creates (fullscreen transcript, Job workspace, Settings workspace).
- The port's crop() is the host's bounded re-encode: it never blocks the render, returns undefined until ready, and repaints when it settles.
- Audit note: The host owns the encode; the fork owns the clip, the erase and the write order.

**Public / extension**
- TuiAltScreenOptions is exported, so the new optional field is an additive public option; existing callers compile unchanged.
- No new exported function or type alias is added at the package root.
- Audit note: Additive optional option only.

**Behavioral coupling**
- A frame with no trusted block emits no SIXEL control and no extra erase; the diff path is otherwise unchanged.
- A horizontally offset or overlay-covered block paints nothing and keeps its identity text; a block whose registered columns reach the scrollbar column also yields, while a non-overlapping trusted anchor keeps its intact DCS and only its row loses the bar glyph.
- The visible clip is honoured by re-encoding, never by cutting the command, and the top-scrolled case paints exactly one variant on the first visible row.
- Leaving the alt screen restores text, never a stale raster.
- Audit note: The paint order is text/border/overlay/scrollbar first, then one DCS per block, matching the WT evidence for per-row erase. The scrollbar's non-overlapping anchor row is the one exception: it keeps the DCS and skips the glyph.

#### Guarding tests

- packages/pi-tui/test/layout.test.ts: X074 - a bottom-clipped anchor requests cropTopRows=0 with the visible row count and paints the ready variant instead of the full command; an unready variant leaves the row empty; a top-scrolled anchor requests its real top crop and is painted on the first visible row; a horizontally offset box schedules no crop and drops the command; a visible auto scrollbar keeps a non-overlapping anchor's exact DCS while other track rows still paint, and still withholds an overlapping or narrow-region DCS without a truncated fragment.
- packages/pi-tui/test/tui-alt-screen.test.ts: X074 - every text row is written before the ONE raster; retiring a block clears the old footprint and leaves no ghost row; an overlay over the block withholds it and the block returns afterwards; a real SGR hover/press/drag/leave of an auto scrollbar keeps a trusted block's DCS (the bar's anchor row yields the glyph, never the raster); the alt screen's exit projection never replays a DCS into the main screen.
- packages/pi-tui/test/tui-alt-screen.test.ts and layout.test.ts upstream groups: the Kitty crop, virtual-placement and iTerm2 cases stay green without a port.
- packages/pi-tui/test/tui-alt-screen.test.ts: X074 review-round guards — a DCS wider than the terminal keeps its ST through the width clamp; the jump-to-end indicator yields an anchor row instead of splicing it; a press-drag selection across a block never rewrites the anchor row and never copies it; and the search INDEX never contains a trusted DCS, so a command substring finds nothing (the row is kept empty to preserve every other row's index).
- packages/pi-tui/test/tui-alt-screen.test.ts: a candidate block covered by a scrollbar/overlay yields (its demand is dropped from the grant set); search indexes candidate rows as empty; copy skips them.
- test/integration/sixel-direct-screen.vitest.ts: 24 distinct transcript images — the newest visible image paints on both screens, scrolling to the top re-encodes the first source after its record was released, and scrolling back down paints the newest again; exiting fullscreen replays fallback text, never a candidate marker. packages/pi-tui/test/tui-alt-screen.test.ts keeps the clear-vs-rewrite and crop/paint-order regressions on the candidate path.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/tui-alt-screen.ts
- src/layout.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream renderLayoutFrame and TuiAltScreen handle only Kitty placements: they crop the APC in place and interleave the image write with the text rows. The fork additionally recognises a registered SIXEL footprint, re-encodes the visible window through the owner, erases every covered row, paints each block last at an absolute row, withholds a covered block and projects a trusted anchor to an empty line on exit. The Kitty crop, the virtual-placement relocation, the iTerm2 branch and every default path are unchanged.

#### Retirement conditions

- Retire when upstream's layout/alt screen provides a clip-aware raster contract that can re-encode a visible window and guarantee the erase/paint order for a non-Kitty protocol, or when the Direct SIXEL product path is removed.
- Retirement must re-run the X074 groups in packages/pi-tui/test/layout.test.ts and tui-alt-screen.test.ts, plus the WT+WSL fullscreen scroll/crop evidence.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Image-8 I8-2A: the WT clear matrix proved a full-footprint per-row erase and that a sliced/relocated command paints outside its box; the layout clip and the alt-screen write order are fork-owned, so the host cannot satisfy the contract. Confirmed against the pinned v1.1.0 tree.

### X075 — Pre-clear submit admission hook for the terminal pasted image path

- Status: `ACTIVE`
- Category: `HARD_HOST_API`
- Risk: `MEDIUM`
- Files: `src/components/editor.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A terminal bracketed paste can carry a local image file path whose attachment read is still in flight when the user presses Enter. The submission must be refused BEFORE the editor clears: submitValue()'s existing order expands the value, clears the draft (retiring the Undo history and the paste registry) and only then fires onSubmit, so the business owner's own refusal runs after the state a retry needs is already gone. No existing public seam can veto the gesture first: onBeforeSubmitClear reserves resources but cannot cancel, and onSubmit is already too late. The host therefore needs exactly one narrow admission hook before the clear; no other fork API is added or changed.

#### Changed surface

- `public onMaySubmit?: (text: string) => boolean` — called by submitValue() with the same expanded, trimmed value onBeforeSubmitClear/onSubmit receive, BEFORE onBeforeSubmitClear and clearDraftAfterSubmit(). Returning false (or throwing) aborts the gesture: no clear, no Undo retirement, no paste-registry reset, no onSubmit dispatch, and no history/ack/business side effect. The host injects the read-only pasted-path delivery predicate; every other submit gesture is unchanged.

#### Dependency map

**Vendor internal**
- submitValue() is the single submit point for the Enter binding, the mouse-complete/click submit path and the paste-marker submit remap (X037), so one hook covers every editor-owned submit gesture without per-key copies.
- The hook runs after the submitted value is computed (paste markers expanded, trailing whitespace trimmed) and before onBeforeSubmitClear(), so the existing scoped-reservation bridge and the clear keep their exact order and release semantics (X064).
- clearDraftAfterSubmit() and the standalone accelerated/plugin clear path (X064) are untouched: those callers make their own pre-clear admission decision (the host checks the same predicate before calling them).
- Audit note: One optional callback; the fork stores no state and, with the hook absent, behaviour is byte-identical to upstream.

**Inheritance / structural**
- The Editor class keeps its constructor, fields and submit pipeline; the hook is an optional public property on the same instance.
- No subclass override point changes: submitValue() stays private and its early return leaves every field exactly as it was.
- Audit note: Additive optional property; no structural inheritance contract changes.

**Host**
- TuiApp assigns the hook on its own host editor and notifies the ONE retry notice itself; a replacement plugin editor never receives the hook and keeps its own submit semantics.
- The host's other submit entry (submitDraft) performs the same read-only check before its own clear, so the two host-owned submit paths cannot drift.
- Audit note: The hook is wired only on the default host composer; it never reaches the extension/editor public boundary.

**Public / extension**
- No exported name, package entry or extension type changes: the property is on the internal vendored Editor component, not on the extension-facing stable API.
- A plugin replacement editor does not inherit the hook, so extension paste/submit behaviour is unchanged.
- Audit note: No new public entry point.

**Behavioral coupling**
- With no hook, Enter submits exactly as before (expand, reserve, clear, dispatch).
- A false return leaves the draft, caret, paste registry and Undo history untouched and never fires onSubmit or onBeforeSubmitClear.
- A true return keeps the ordinary pipeline and dispatches exactly once.
- The hook cannot run for a non-submit key or for the standalone clear path.
- Audit note: The host's only false return is a terminal pasted image path whose attachment read is still in flight.

#### Guarding tests

- packages/pi-tui/test/editor.test.ts: 'onMaySubmit false aborts the submit before the clear and keeps draft and Undo history'
- packages/pi-tui/test/editor.test.ts: 'onMaySubmit true keeps the ordinary submit: dispatch once and clear the draft'

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/components/editor.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream Editor.submitValue expands the value, clears the draft/undo/paste registry and dispatches onSubmit with no veto point. The fork adds one optional onMaySubmit predicate consulted before the clear; a false return aborts the gesture with no state change. Every other submit rule (empty-value handling, history, paste expansion, onBeforeSubmitClear ordering, X037 submit remap) is unchanged.

#### Retirement conditions

- Retire when the upstream (or an existing host-visible seam) can veto a submit before the draft/undo clear, or when terminal pasted image paths no longer need a pre-clear delivery gate.
- Retirement must re-run the onMaySubmit group in packages/pi-tui/test/editor.test.ts and the host-side pasted-image delivery tests.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Confirmed against the pinned v1.1.0 tree that submitValue() has no pre-clear veto and that onBeforeSubmitClear cannot cancel the gesture. The hook was authorized as the one necessary fork exception for the refused-while-attaching UX; all host-side delivery gates use the same read-only predicate.

### X076 — One-shot Markdown source-to-painted-cell proof seam

- Status: `ACTIVE`
- Category: `PUBLIC_COMPONENT_CONTRACT`
- Risk: `HIGH`
- Files: `src/components/markdown.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

Transcript search must map a semantic source range to the exact terminal cells an Assistant Markdown card painted. The host-neutral OSC 8 witness cannot prove that generally: Markdown's backslash-escape and LaTeX lexers consume a sentinel control-string terminator inside emphasis and math tokens, token-shape rewrites change the painted text, and composite cards (shared definitions, bullets, visual/plugin owners) sanitize or split their inputs before any witness could survive. Only the Markdown renderer itself knows which leaf token, wrap row and layout prefix produced each painted cell, so the proof has to be renderer-internal and one-shot over the component's own source.

#### Changed surface

- `public proveSourceSpan(range: { start: number; end: number }, width: number): MarkdownSourceCellProof` — component-local UTF-16, half-open range over the component's own sanitized source. It runs the SAME parser and renderer with zero-width sentinels around the single emitted piece of the target leaf, accepts the render only when the sentinel-stripped rows are byte-identical to the normal `render(width)`, and recovers one or more `{ row, startCol, endCol }` painted runs, including a range that wraps across painted rows.
- `export type MarkdownSourceCellProof` — `PROVEN` (segments), `NOT_PAINTED` (`HIDDEN_LINK_TARGET` when hyperlinks are on, `MARKUP_ONLY` for parser-proven delimiters) or `UNPROVEN` with one of `SOURCE_PROJECTION`, `TOKEN_ORIGIN`, `REFLOW`, `RENDER_EQUIVALENCE`, `STALE_RENDER`, `COMPOSITE_OWNER`.
- `render(width)` is split into cache read/write plus `renderLines(width, proofMode)`; the normal path stays byte- and lifecycle-identical, while a proof render may reuse cached normal blocks for non-intersecting top-level tokens and never writes `cachedLines`, `blocks` or the highlighted-code cache.
- v1.12.0: proof-mode renderLines keeps U1 streaming inline-lex caches isolated via if (!proofMode) guards on lexedBlocks and cachedTokens, runs removeHtmlCommentBlocks in both normal and proof renders for byte-aligned token trees, and expands #12045 image hard-break sublines with layout RowSelectionMeta in lockstep (X081).

#### Dependency map

**Vendor internal**
- The origin map is built over the ACTUAL cached token tree, one ordered cursor per parent: list items, table cells and inline children are consumed in source order, and blockquote/list-item content is located through its stripped block view so multi-line children keep their real absolute offsets.
- Sentinels are injected only into the emitted text of the one intersecting leaf (text/escape/codespan/inline html/literal LaTeX), into the printed link fallback that paints a destination, and into the exact styled line of a fenced code block whose ANSI-stripped text equals the source line.
- Proof mode never stores rendered blocks and never consumes the block cache as proof output; a proof render reuses a cached normal block only when its token does not intersect the request.
- `tokens`, `blocks` and the proof state stay weak/short-lived: no persistent source map, no second Marked instance, no second AST and no Session-owned state.
- Audit note: The trace lives entirely inside one synchronous call and is cleared in a finally block.

**Inheritance / structural**
- `Markdown` keeps its constructor, public render contract and cache fields; it gains one short-lived proof-state field and one hyperlink-capability epoch stamp used only to refuse a stale proof.
- The render body is split into `render()` (cache read/write only) and private `renderLines()`; the normal branch keeps the same block reuse, padding, flattening and cache assignments.
- No new subclass or override point is introduced.
- Audit note: Additive private surface; the normal render path is unchanged.

**Host**
- No host wiring is added in this change: the root Host still renders Assistant Markdown unchanged.
- Declared consumers are the later Host card composition step, which must convert Markdown component rows/columns to card-relative offsets and keep composite/plugin owner decisions outside Markdown.
- Markdown never returns `COMPOSITE_OWNER`: a composite card's ownership decision belongs to that card's owner, and a request that no single Markdown leaf emitted stays `UNPROVEN`.
- Audit note: F1 proves only the fork component capability; the Host Full-search product behavior is owned by the follow-up Host work.

**Public / extension**
- Only `type MarkdownSourceCellProof` is re-exported from the fork index; the parser, token tree, origin map and sentinel state stay private.
- No extension entry point, plugin API or terminal-facing surface changes.
- Audit note: No public token-position API and no mutable tracing state.

**Behavioral coupling**
- With no proof call, render output bytes, SGR/OSC 8 sequences, hyperlink targets, wrapping, block-cache identity and highlighted-code caching are unchanged.
- A proof is accepted only when sentinel-stripped proof rows equal the cached normal rows element-wise and exactly one leaf emitted the requested range; the recovered painted text must equal the source slice.
- A hidden link/definition destination with hyperlinks enabled is `NOT_PAINTED`; with hyperlinks disabled the printed fallback destination is traced and the business href is never rewritten.
- Escapes, entities, literal `renderLatex:false` math and glyph-preserving code highlighting prove; unclosed math, transformed LaTeX, glyph-rewriting highlighters, block HTML, composite ranges, grapheme splits and stale capability epochs do not.
- A request may span several wrapped rows; the continuation prefix/content end are inferred from boundary columns and an ambiguous reconstruction is refused.
- Audit note: Everything that cannot be tied to one emitted leaf fails closed instead of guessing the closest visible occurrence.

#### Guarding tests

- packages/pi-tui/test/markdown.test.ts: 'proves exactly the requested occurrence of a plain paragraph'
- packages/pi-tui/test/markdown.test.ts: 'proves heading, strong, em and strikethrough text'
- packages/pi-tui/test/markdown.test.ts: 'proves nested list items and quoted text, including continuation lines'
- packages/pi-tui/test/markdown.test.ts: 'proves a link label and keeps the hidden destination unclaimed'
- packages/pi-tui/test/markdown.test.ts: 'proves the printed destination when hyperlinks are disabled'
- packages/pi-tui/test/markdown.test.ts: 'proves a reference definition target printed by its using link'
- packages/pi-tui/test/markdown.test.ts: 'proves fenced code text and refuses a highlighter that rewrites the glyphs'
- packages/pi-tui/test/markdown.test.ts: 'proves renderLatex:false inline and display math source text'
- packages/pi-tui/test/markdown.test.ts: 'returns every painted row when one occurrence spans a soft wrap'
- packages/pi-tui/test/markdown.test.ts: 're-proves the same component after width changes'
- packages/pi-tui/test/markdown.test.ts: 'proves CJK, ZWJ and wide grapheme text without splitting a cluster'
- packages/pi-tui/test/markdown.test.ts: 'proves table cell text, including a wrapped cell, and refuses a table fallback'
- packages/pi-tui/test/markdown.test.ts: 'reports markup-only delimiter ranges as not painted'
- packages/pi-tui/test/markdown.test.ts: 'refuses ranges that are not one painted leaf'
- packages/pi-tui/test/markdown.test.ts: 'refuses invalid, shifted and grapheme-splitting ranges'
- packages/pi-tui/test/markdown.test.ts: 'keeps the normal render byte-identical and cached across a proof'
- packages/pi-tui/test/markdown.test.ts: 'drops stale proofs after setText and invalidate without stale ranges'
- packages/pi-tui/test/markdown.test.ts: 'returns STALE_RENDER across a capability change until invalidate()'
- packages/pi-tui/test/markdown.test.ts: X076 proofMode isolation — a warm proof render does not populate lexedBlocks/cachedTokens or replace blocks; X081 #12045 image hard-break metadata alignment test.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/components/markdown.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream v1.12.0 adds HTML comment hiding, streaming inline-lex caches (lexedBlocks), image hard-break row splitting (#12045), block text style contexts (#12697) and openable-link filtering; it has no source-cell proof seam, no proof-mode cache isolation and no X081 row selection metadata. The fork composes the proof wrapper/metadata provenance with every upstream feature, guards lexedBlocks with proofMode, and keeps proof output sentinel-equivalent to the normal render.

#### Retirement conditions

- Retire when upstream Markdown exposes an equivalent component-local source-to-painted-cell proof (or the renderer is replaced by one that does).
- Retirement must re-run the 'Source-cell proof (proveSourceSpan)' group in packages/pi-tui/test/markdown.test.ts and re-qualify every Host consumer on the new renderer.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Re-audited at v1.12.0: integrated upstream #11755 HTML comments, #12045 image hard-break split, #12697 applyBlockTextStyle and 119d5c9e15 link eligibility with X076 proofMode/printedHref and X081 pushSelectionRow/metadata; added proofMode lexedBlocks isolation and #12045 metadata alignment regressions. Consumers test/domain/transcript-rendering.vitest.ts and test/tui/visual-assistant-body.vitest.ts remain green.

### X077 — Native Kitty image-block preemption by visible overlays

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/tui.ts`, `src/terminal-image.ts`, `src/tui-main-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

compositeTuiLine() protects a Kitty/iTerm2 APC from being sliced as text, but when a Native Kitty placement shares a row with a visible overlay it returns the image anchor and silently drops the overlay text, while the placement's other rows keep painting over the framed overlay. Only TuiBase.compositeOverlays() knows both the real overlay layout and the final frame it is about to write, so it is the one place that can preempt the block before compositing; the physical Screen keeps owning the old placement's delete and the later re-place.

#### Changed surface

- TuiBase.hideImagesUnderOverlay (upstream #12109 back-to-front per-overlay row+column intersection loop) is integrated with X077 nativeKittyBlock admission: only a=p/a=T with positive ids are considered (a=t upload-only, U=1 virtual, p=0/absent placement-less anchors are never stripped), intersecting a=p placements are recorded in preemptedKittyImageIds for placement-only delete, and a=T stays hard-delete; iTerm2 rows use upstream #12109 strip semantics; SIXEL stays on X072/X073.
- A candidate block whose row span intersects a visible overlay that renders at least one row is removed from THIS frame's projection by blanking its anchor line; the overlay then composites normally on that empty base, so the whole placement yields instead of only the touched row.
- Nothing persistent is added: the input lines, components, overlay stack, renderedOverlayLayouts and image owners are untouched, each visible overlay is still rendered exactly once, and a frame without a visible overlay or without a candidate anchor emits the same bytes as before.
- A preempted `a=p` placement is removed by PLACEMENT ONLY and by its OWN placement id (`a=d,d=i,i=<image>,p=<placement>`): its id is recorded per frame, the Screen reads the placement id of the line the previous frame really showed, and the image data stays resident. A sibling placement of the same image id is therefore never LEFT removed (when the frame rewrite range includes it, it is re-placed within the same frame), and an occurrence this Core does not own can be shown again after the overlay closes. The same rule also keeps an `a=p` block whose placement is unchanged and is re-written by this frame from freeing its data. An `a=p` anchor without a POSITIVE placement id is not preempted at all: the protocol treats an absent `p` and `p=0` identically as no explicit placement id, and the admission predicate accepts only the same positive 1..4294967295 ids the Screen's header parser accepts, and an `a=T` line keeps the existing hard delete because its payload is inline and is re-transmitted on restore.
- TuiMainScreen.fullRender(true) uses the same `a=p` data-preserving deletion as deleteChangedKittyImages: a placement whose (imageId, placementId) is still in the new frame or is preempted is removed with deleteKittyImagePlacement (d=i), and only image ids with no protected placement receive deleteKittyImage (d=I); TuiBase.compositeOverlays also scans a bounded window above viewportStart so an anchor scrolled above the viewport whose multi-row block still reaches it is preempted (blanked and recorded), not re-emitted over the overlay
- when previousLines was cleared by the forced-redraw reset or the old anchor had no positive placement id, an image id that newLines still re-places with an a=p anchor is removed with the image-wide placement-only deleteKittyImagePlacement(id) instead of deleteKittyImage(id)
- a sibling placement of a protected image id that this frame removes is still deleted by its own exact deleteKittyImagePlacement(id, placementId) in both the differential deleteChangedKittyImages path and deleteFullRenderKittyImages (the data-free d=I stays suppressed; differential rendering never clears the screen, so the removed sibling's pixels must not remain)
- in the forced-redraw reset branch an image id this frame's visible overlay preempted is also deleted as placement-only deleteKittyImagePlacement(id), not d=I, even though compositeOverlays blanked its anchor from newLines

#### Dependency map

**Vendor internal**
- TuiBase.compositeOverlays() is the one compositor both screens call: TuiMainScreen.doRender() and TuiAltScreen.doRender() consume the same projected lines, so the rule is not duplicated per screen.
- The block height comes from the existing getKittyImagePlacementRows() over the frame's real anchor line; the scan adds no parser, registry, cache or second image owner.
- A blanked anchor is an ordinary empty base line: TuiMainScreen's existing changed-range and per-id placement delete, and TuiAltScreen's existing deleteAllKittyPlacements() plus re-place, keep owning erase and restore.
- compositeTuiLine() itself is untouched, so its public image-line early return and every other caller keep their current semantics.
- The new per-id placement-delete encoder and the per-frame preempted-id set are the only additions; no durable state, registry or second image owner is created, and a frame without a visible overlay clears the set.
- The delete form is chosen from the placement identity of the PREVIOUS frame line (same image id AND same placement id) plus the per-frame preempted set; the header parser now also exposes `p`, and no second placement registry is created.
- Audit note: One viewport-bounded scan inside the existing compositor; no constructor, option, cache or lifecycle change.

**Inheritance / structural**
- TuiMainScreen and TuiAltScreen inherit the compositor unchanged; neither screen gets a copy of the rule.
- Overlay rows and heights are the compositor's own already-resolved layout values, not a second geometry calculation.
- A screen with no overlays takes the identical upstream path: compositeOverlays() returns the input lines before any scan.
- Audit note: Shared primitive change with an explicit sibling guard in the Alt Screen suite.

**Host**
- The Host's NativeKittyImage paints a managed `a=p` anchor and registers its real geometry; no Host call, capability, protocol setting or option is added.
- Image deletion remains the Core/facade's permission: the main screen's writer delete for a managed id is still translated by KittyTerminalFacade into a scoped `a=d,d=i` whose data stays resident for the re-place.
- No Host/Direct/Remote state, session data or attachment is read or written by the compositor.
- A foreign `a=p` occurrence (uploaded by another owner) keeps its data: the Core injects no transmission for it and never translates its scoped placement delete into a data free.
- Audit note: Client-local presentation only; the graphics Core stays the single image owner.

**Public / extension**
- No exported name, option or signature changes: existing showOverlay() callers need no new entry point.
- An extension overlay gets the same preemption as a Host overlay because visibility comes from the live overlay stack, not from a component allowlist.
- An overlay can only make a frame's pixels yield; it cannot free, transmit or re-place any image data.
- Audit note: Behavioral addition through the existing overlay surface.

**Behavioral coupling**
- A Native placement that intersects a visible overlay paints no pixels in that frame; the overlay text lands on the anchor row and on the covered body rows.
- A block with no row intersection stays byte-identical; a frame with no visible overlay, with only hidden overlays or with a zero-height overlay emits no additional APC.
- The same image id and placement id return after the overlay closes, with no re-transmission while the payload is resident and no `CSI 2J`/`CSI 3J`; covering one placement never leaves a sibling placement of the same image id removed.
- SIXEL, iTerm2, `a=t` upload-only and `U=1` virtual lines keep their existing paths; Alt Screen keeps its placement clear and re-place contract.
- Audit note: Frame projection only: no destructive clear, no second overlay render and no new durable state.

#### Guarding tests

- packages/pi-tui/test/tui-render.test.ts: X077 - native placements yield on anchor/body rows and restore; a=p placement-only deletes; a=T hard deletes; upload-only and virtual lines keep exact bytes; iTerm2 rows follow U1 #12109 row+column strip; overlay frames emit no destructive clear.
- packages/pi-tui/test/overlay-terminal-image.test.ts: upstream #12109 cases (column-disjoint side-by-side, overlay-over-overlay, iTerm2) pass with X077 integrated in hideImagesUnderOverlay.
- packages/pi-tui/test/tui-alt-screen.test.ts: X077 displayed native placement preemption and restoration.
- test/tui/kitty-graphics-owner.vitest.ts: real NativeKittyImage -> TuiMainScreen -> KittyTerminalFacade -> terminal chain preserves foreign ids and placement-only deletes.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- src/tui.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream #12109 hideImagesUnderOverlay strips any intersecting Kitty/iTerm2 image line by row+column extent, without action/U=1/placement-id filtering and without preemptedKittyImageIds placement-only tracking. The fork integrates X077 nativeKittyBlock admission and preemptedKittyImageIds into that upstream loop, preserving data-resident a=p deletes, hard a=T deletes, and X072/X073 SIXEL separation.

#### Retirement conditions

- Retire when upstream's overlay compositor can guarantee the same native-placement occlusion, erase and same-image restore without a destructive clear or a second image owner.
- Retirement must re-run the X077 group in packages/pi-tui/test/tui-render.test.ts, packages/pi-tui/test/tui-alt-screen.test.ts and test/tui/kitty-graphics-owner.vitest.ts.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Re-audited at v1.12.0: U1 #12109 moved main-screen hiding into hideImagesUnderOverlay (back-to-front overlay loop, row+column extent, stripImageSequences, iTerm2 coverage). X077 now integrates nativeKittyBlock admission + preemptedKittyImageIds + placement-only/hard-delete bookkeeping inside that function; upload-only a=t, virtual U=1 and placement-less p anchors are never stripped. All X077/overlay-terminal-image tests passed on the candidate. The overlay pullback scan bound now matches hideImagesUnderOverlay so a far above-viewport placement hidden by an overlay is re-prepared and restored on close.

### X078 — Changes above the viewport never clear the screen or scrollback

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/tui-main-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The differential renderer compared every document row from 0, so any change ABOVE the physical viewport (e.g. a spinner pushed into scrollback that keeps animating, or a streaming block that scrolled off) set firstChanged below prevViewportTop and forced fullRender(true): CSI 2J + CSI H + CSI 3J plus a full repaint of the whole document on every animation tick. In a small pane this is a continuous whole-screen flicker and it also rewrites (destroys) the terminal scrollback, including pre-TUI history. The physical screen cannot address rows above the viewport top without clearing them, so committed scrollback must be treated as immutable by the incremental path; only a full render (width/height change, shrink that would move the viewport up, or an image-range expansion) may rewrite it. The same immutability covers image state: a skipped off-screen image swap must not replace the cleanup record for the image the terminal still holds, or a later destructive clear would leave that placement orphaned.

#### Changed surface

- doRender() starts the first/last-changed scan at the current viewport top (diffScanStart = heightChanged ? 0 : prevViewportTop): text changes in rows [0, prevViewportTop) no longer produce a changed row and no longer force a full redraw. Height changes keep the whole-buffer scan (Termux relies on it; non-Termux already full-rendered above).
- The full-redraw guard above the paint path keeps the image-expansion case (firstChanged < prevViewportTop, still reachable through expandChangedRangeForImages) and additionally fires when the new content no longer fills the previous viewport (frameViewportTop < prevViewportTop): the viewport cannot move UP differentially, so the shrink case restores the tail view with a full redraw instead of leaving blank rows at the bottom.
- The no-changes fast path keeps the previous raw-line cache for the skipped prefix [0, diffScanStart): the terminal still holds the committed text there, so the raw cache stays paired with the untouched processed lines and a later full render reprocesses those rows from their current raw instead of replaying a stale processed line.
- Committed scrollback consequently keeps the text as it was when the row was last painted (or as a later full render rewrote it); an off-screen animation tick writes no rows, no clear sequences (2J/3J) and no image commands (only the per-frame hardware-cursor bookkeeping sequence emitted by positionHardwareCursor remains).
- Every incremental commit (no-change, deleted-lines and painted paths) keeps the PREVIOUS text, raw and image-metadata caches for the skipped prefix [0, diffScanStart) and rebuilds previousKittyImageIds from the merged ids, so the model keeps matching committed scrollback: an off-screen Kitty swap is never recorded as emitted, the still-placed image stays in the cleanup record, and a later full render deletes exactly the images still physically placed.
- The deleted-lines path applies the same viewport-move-up rule as the paint path (frameViewportTop < prevViewportTop); it subsumes the old targetRow < prevViewportTop check, so a pure tail deletion that would move the viewport up restores the tail view instead of leaving blank rows at the bottom.

#### Dependency map

**Vendor internal**
- TuiMainScreen.doRender() owns the diff scan, the full-redraw guard and the no-changes fast path; expandChangedRangeForImages() may still lift firstChanged above the viewport and keeps its full-redraw fallback.
- projectSixelCandidates() (X073) reads previousLines/previousRawLines for rows above the viewport; its preservation and text-fallback transitions only involve UNCHANGED raw tokens, for which the skipped-prefix raw restore is a no-op.
- Audit note: The change is confined to the differential-rendering flow of the main screen; SIXEL/kitty projection contracts are unchanged and covered by the existing X073/X077 suites.

**Inheritance / structural**
- TuiMainScreen extends TuiBase; TuiAltScreen renders the alt screen and has its own diff loop that is NOT touched by this divergence.
- Audit note: No subclass or sibling consumer of the main-screen diff scan exists in the fork.

**Host**
- The host renders the regular transcript through TuiMainScreen; every component above the viewport (spinner ticks, streaming tool cards) previously forced a full clear per tick.
- Audit note: Host-visible behavior change: off-screen updates no longer clear the screen; the visible viewport is untouched and full renders keep the existing 2J/H/3J contract for width/height/shrink.

**Public / extension**
- None found (audited).
- Audit note: The Screen's diff internals are not part of the extension surface; custom components keep rendering whole-line arrays and observe only that off-screen rows are no longer rewritten per tick.

**Behavioral coupling**
- An off-screen-only change produces no row, clear or image writes (only the per-frame hardware-cursor bookkeeping sequence remains) and no fullRedraws growth.
- A change inside the viewport stays differential and is repainted.
- A mixed frame (off-screen + in-viewport change) repaints only the in-viewport rows without clearing.
- A shrink that would move the viewport up (frameViewportTop < prevViewportTop) still full-renders and restores the tail view, including the variant whose changed rows stay inside the old viewport (previously differential with blank bottom rows).
- A released SIXEL history fallback is still width-clamped before any full render writes it (X073 invariant, now exercised through a height-change full render).
- A pure tail deletion that would move the viewport up full-renders and restores the tail view.
- An off-screen Kitty image swap keeps the still-placed image in the cleanup record; a later full render deletes it and paints the current image.
- Audit note: The visible contract is: committed scrollback is immutable for the incremental path; the physical viewport follows the tail for first render, append, resize and shrink.

#### Guarding tests

- packages/pi-tui/test/tui-render.test.ts: X078 - an off-screen spinner tick loop (20 ticks, 30 lines in a 10-row terminal) produces no full redraw and no CSI 2J/3J while the viewport stays unchanged; a real in-viewport change stays differential and is repainted; a mixed frame repaints the in-viewport row without clearing.
- packages/pi-tui/test/tui-render.test.ts: the existing full-redraw suite still pins width/height/shrink full renders, including 'full re-renders when deleted lines move the viewport upward' and the transient-component branch switch.
- packages/pi-tui/test/tui-sixel-main.test.ts: X073 - 'a released history fallback is width-clamped before a full render can write it' now forces the same-width full render through a height change instead of an above-viewport text change (X078 removed that trigger); the clamp assertions are unchanged.
- packages/pi-tui/test/tui-render.test.ts: X078 - a shrink that would move the viewport up while a viewport row changed (clearOnShrink explicitly off) full-renders and restores the exact tail viewport, pinning the second full-redraw disjunct with its own witness.
- packages/pi-tui/test/tui-render.test.ts: X078 - a pure tail deletion that would move the viewport up (clearOnShrink explicitly off) full-renders and restores the exact tail viewport, pinning the deleted-lines viewport rule.
- packages/pi-tui/test/tui-render.test.ts: X078 - an off-screen Kitty image swap next to a visible text change stays differential, never touches the placed image, and the next full render deletes the still-held image and paints the current one; removal of either the merged-prefix commit or the deleted-path rule turns the corresponding test red.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-main-screen.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream scans the whole buffer from row 0 and full-renders (CSI 2J/3J + full repaint) whenever any row above the viewport changes, so an animating component in scrollback clears and repaints the screen on every tick. The fork clamps the differential scan to the viewport, keeps committed scrollback immutable on the incremental path, and confines full renders to width/height changes, viewport-moving shrinks and image-range expansions.

#### Retirement conditions

- Retire when upstream adopts viewport-clamped differential rendering with immutable committed scrollback and the same viewport-move-up full-render guard.
- Retirement must re-run the X078 group in packages/pi-tui/test/tui-render.test.ts and the X073 group in packages/pi-tui/test/tui-sixel-main.test.ts.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Source-verified against the pinned v1.5.0 tree (f9a2636): the upstream diff loop starts at row 0 and full-renders on firstChanged < prevViewportTop. Evidence level is the fork test suite (1481 pass incl. the new X078 group); the real-terminal flicker reproduction belongs to the PR record, not this ledger. Every incremental commit now keeps the full previous cache (raw, processed text and image metadata) for the skipped above-viewport prefix, so the model equals committed scrollback; a later full render reprocesses the raw, repaints the row and deletes exactly the images the model still holds.

### X079 — SelectList retires a pressed row when an effective wheel moves the selection

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `MEDIUM`
- Files: `src/components/select-list.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The select list records the row identity a mouse press started on, and a synthesized click may only activate that exact identity. The wheel branch moves selectedIndex and repaints, but it did not retire the pressed identity. The painted-row hit map is built from the FINAL rows of the last render, and the wheel only moves the visible window's start when the selection leaves the half-window; with a list at or below the visible cap (or a selection still inside the window) the pressed row keeps showing the SAME item after the wheel. The stale release then activates the pre-wheel item — in the mounted editor autocomplete this applies the old completion and closes the dropdown. Upstream has the same behavior; the fork now treats an EFFECTIVE wheel (the selection actually moved) as a gesture boundary, while a boundary/zero-effect wheel keeps the existing same-cell contract so a clamped wheel never cancels a legitimate press.

#### Changed surface

- SelectList.handleMouse wheel branch: when the wheel actually moved selectedIndex, clear mousePressedItem together with notifySelectionChange(); the subsequent same-cell click fails its exact-identity check and activates nothing.
- A wheel that cannot move the selection (first/last item boundary or empty list) keeps the pressed identity: the existing same-cell contract is unchanged.
- No new public API, no change to the press/click identity rules, no change to the rendered rows or the selection window math.

#### Dependency map

**Vendor internal**
- The Editor's internal autocomplete dropdown forwards press/click/wheel to its own SelectList instance through the mouse-parity wrapper; the wrapper's own pressed-list identity and the painted-list fence are unchanged.
- SelectList.onSelect / onSelectionChange callbacks keep their existing semantics and ordering; only the pressed identity is retired on an effective wheel.
- Other SelectList consumers (the slash-command and any host-side select lists) share the same primitive and therefore the same guard; no consumer relied on activating a pre-wheel item after the wheel moved the selection.
- Audit note: The change is confined to the wheel branch of one component; the render, hit-map construction and click identity rules are untouched.

**Inheritance / structural**
- SelectList implements Component directly and is not subclassed in the fork; no subclass or structural consumer overrides the pressed identity.
- The Editor mounts the list privately (not in the TUI tree) and rewrites dispatch targets to itself; that wrapper does not read SelectList's private pressed state.
- Audit note: No inheritance or structural edge reaches the pressed item.

**Host**
- src/tui/file-completion path commands use the fork Editor autocomplete; the host does not construct SelectList directly for the dropdown.
- The mounted fullscreen editor autocomplete journey (real SGR press -> wheel -> release) no longer applies the pre-wheel completion; a fresh click still applies the live selection.
- Audit note: Host-visible behavior change: a stale completion can no longer be submitted from a pre-wheel press; fresh clicks and keyboard Tab accept the live selection as before.

**Public / extension**
- SelectList is exported from the fork's public index; its public methods and callbacks are unchanged, and the pressed identity is private.
- No extension-facing type or option changes.
- Audit note: Purely behavioral hardening inside an existing component.

**Behavioral coupling**
- Press item A -> effective wheel moves the selection to B (A still painted on the pressed row) -> same-cell release activates NOTHING and the list stays open.
- Press item A -> wheel at the first/last boundary (selection cannot move) -> same-cell release still activates A (existing contract).
- Press item A -> filter/repaint swaps the row identity -> release still activates nothing (pre-existing exact-identity rule).
- Keyboard selection (arrow/PageUp/PageDown) followed by Enter/Tab is unaffected.
- Audit note: The guard is keyed on the selection ACTUALLY moving, not on the wheel event alone.

#### Guarding tests

- packages/pi-tui/test/select-list.test.ts: retires a pressed row when an effective wheel moves the selection (X079) — fails on the previous code
- packages/pi-tui/test/select-list.test.ts: keeps a pressed row across a boundary wheel that cannot move (X079)
- test/integration/autocomplete-active-screen-repaint.test.ts: fullscreen stale autocomplete press journey (end-to-end positive; the discriminating guard is the SelectList unit test above)

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/components/select-list.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Upstream moves selectedIndex on a wheel without retiring the pressed row; the fork clears the pressed identity only when the selection actually moved, so an effective wheel cannot activate the pre-wheel item while a zero-effect boundary wheel keeps the same-cell gesture.

#### Retirement conditions

- Retire when upstream retires the pressed row on an effective wheel (or otherwise makes the stale release inert), then run the SelectList unit regressions and the mounted editor autocomplete journey.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Added by PR-4 R6 (stale autocomplete completion). The mounted probe reproduced the old completion being applied after an effective wheel; the fork unit regression fails on the previous code and the boundary control keeps the existing same-cell contract.

### X080 — Direct iTerm2 OSC 1337 remains available inside AltScreen

- Status: `ACTIVE`
- Category: `BUGFIX_MISSING_UPSTREAM`
- Risk: `HIGH`
- Files: `src/tui-alt-screen.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

The fork suppressed the process-wide iTerm2 image capability whenever AltScreen started, then restored it on stop. That made the existing Image OSC 1337 path unavailable in every leased Viewer and caused stale capability state to cross the screen boundary. Direct iTerm2 now keeps its authoritative capability unchanged across AltScreen entry/exit so host callers can explicitly admit the protocol. A visible overlay that intersects an iTerm2 image block must also win the frame: the image yields while covered and returns after close, so overlay text is never painted over by pixels.

#### Changed surface

- TuiAltScreen.beforeTerminalStart no longer replaces getCapabilities().images="iterm2" with null.
- TuiAltScreen.afterTerminalStop no longer restores a saved process-wide capability snapshot; AltScreen never mutates that cache.
- The root ImageViewer, SvgViewer and SvgThumbnail admit effective protocol="iterm2" through the existing fork Image OSC 1337 renderer.
- SVG thumbnail iTerm2 pixel rows remain non-clickable because the component has no committed physical geometry authority; View/Copy actions remain available.
- PI_IMAGE_PROTOCOL=none still creates no graphics owner and paints truthful text fallback with no OSC 1337 bytes.
- Main-screen iTerm2 overlay preemption is delegated verbatim to upstream v1.12.0 #12109 hideImagesUnderOverlay (row+column extent + stripImageSequences); the local iterm2ImageBlockRows/tui.ts hunk was deleted.

#### Dependency map

**Vendor internal**
- X080 owns two fork behaviors: AltScreen iTerm2 capability lifetime (src/tui-alt-screen.ts) and TuiBase.compositeOverlays iTerm2 image-block preemption (src/tui.ts); Kitty and SIXEL ownership stays with X077/X074.
- The single process-wide capability cache remains the fork terminal-image authority; no second detector or cache was added.
- TuiBase.compositeOverlays (src/tui.ts) iTerm2 block preemption
- Audit note: X080 owns TWO fork hunks: the AltScreen capability-lifetime change in src/tui-alt-screen.ts and the Direct iTerm2 overlay-block preemption in src/tui.ts. Kitty upload/placement and SIXEL screen ownership remain X077/X074 territory and are unchanged.

**Inheritance / structural**
- TuiAltScreen remains the only fork AltScreen implementation and keeps the existing imageProtocolOverride precedence.
- Audit note: No subclass or sibling fork consumer relies on savedCapabilities.

**Host**
- Host image workspace callers receive the same ImageGraphics/terminal surface; only Direct iTerm2 is newly paintable inside the existing workspace.
- Audit note: No Host API or attachment quota changed.

**Public / extension**
- None found (audited).
- Audit note: AltScreen capability lifetime is not part of the public extension surface.

**Behavioral coupling**
- Direct iTerm2 emits OSC 1337 Image bytes inside AltScreen when the static capability is retained; the fork Image path handles cursor-up placement without the old process-wide suppression.
- PI_IMAGE_PROTOCOL=none remains text-only and the root SVG/Image viewer gates fail closed when no protocol is admitted.
- The root Retry affordance and sink re-check live preview permission, so capability revocation cannot expose Retry or start another raster.
- A visible overlay intersecting the rows of a Direct iTerm2 inline image makes the whole block yield that frame (anchor dropped, covered rows cleared) and the image is re-emitted when the overlay closes, so overlay text is never covered by pixels.
- Audit note: Unit/fork wire tests and root viewer tests guard the protocol, live-permission and overlay-preemption behavior. On the installed tarball a real iTerm2 verifies the Regular SVG thumbnail, the fullscreen OSC 1337 Preview at 100x30/44x20/30x10/80x24, Tab to Source, CSI-u Escape back to the transcript, Copy of the exact source, the raster ImageViewer with its Esc return, the PI_IMAGE_PROTOCOL=none text fallback, the kitty mismatch negative, an overlay over a painted image that is readable while the image yields and restores on close, and a stale click after the image left the viewport. A tmux 3.8 run verifies the multiplexer text-only negative, long Source scrolling and session-switch release. Evidence lives outside repository docs.

#### Guarding tests

- packages/pi-tui/test/tui-alt-screen.test.ts: X080 — iTerm2 emits OSC 1337 and does not emit Kitty/OSC133 zone commands.
- packages/pi-tui/test/tui-alt-screen.test.ts: X080 — AltScreen leaves the process capability unchanged across an instance Kitty override.
- packages/pi-tui/test/tui-alt-screen.test.ts: X080 — an AltScreen overlay preempts a covered Direct iTerm2 image block and the image is re-emitted after close.
- packages/pi-tui/test/tui-render.test.ts: overlay-terminal-image suite covers U1 #12109 hideImagesUnderOverlay iTerm2 row+column hiding and restoration with the fork X077/X080 guards.
- test/client/svg-viewer.vitest.ts: live capability revocation hides Retry and starts no new raster.
- test/client/transcript-image-viewer.vitest.ts: Direct iTerm2 preserves original JPEG MIME and exact OSC 1337 payload bytes.

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- packages/tui/src/tui.ts
- Relevant issues/PRs:
- None recorded; issue/PR state was not used as semantic proof.
- Remaining semantic delta: Pinned upstream v1.12.0 still suppresses the process-wide iTerm2 capability while AltScreen is active (savedCapabilities + setCapabilities({...images: null}) in beforeTerminalStart, restore in afterTerminalStop); the fork removes that suppression and keeps the capability stable. Upstream #12109 hideImagesUnderOverlay now provides main-screen iTerm2 overlay row+column hiding, so that hunk is upstream and only the AltScreen capability divergence remains in X080.

#### Retirement conditions

- Retire only if upstream introduces an equivalent AltScreen iTerm2 capability-lifetime contract, or the product deliberately removes Direct iTerm2 workspace support with an explicit Owner decision.
- Retirement must rerun the X080 AltScreen fork wire tests and the real iTerm2 qualification matrix.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Audited against pinned upstream 145f6b3a (v1.12.0), which still contains the old iTerm2 AltScreen suppression/save/restore behavior; X080 is therefore a real fork divergence limited to src/tui-alt-screen.ts. Upstream #12109 hideImagesUnderOverlay now owns main-screen iTerm2 overlay hiding (row+column strip + restore), replacing the deleted local iterm2ImageBlockRows loop. Root/fork tests pass; physical iTerm2 qualification evidence remains outside repository docs.

### X081 — Fullscreen transcript copy uses logical displayed text

- Status: `ACTIVE`
- Category: `LOCAL_UX`
- Risk: `HIGH`
- Files: `src/selection-row-metadata.ts`, `src/utils.ts`, `src/components/text.ts`, `src/components/markdown.ts`, `src/components/scroll-view.ts`, `src/tui.ts`, `src/tui-alt-screen.ts`, `src/index.ts`
- Last audited: `2026-12-29`
- Baseline compared: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`

#### Why it exists

A fullscreen transcript drag must copy the logical displayed text: layout padding and role/chrome prefixes are excluded, soft-wrap whitespace is restored exactly, real newlines and content indentation survive, and blank/folded/table structure keeps its visible boundaries. The physical render array alone cannot distinguish a soft wrap, a real newline or a dropped space, so a string-only clipboard wrapper cannot recover the logical text. The host needs a sparse, render-array-bound provenance sidecar plus one opt-in on the transcript ScrollView; no second document, selection owner or clipboard transport is introduced.

#### Changed surface

- A module-local WeakMap binds immutable RowSelectionMeta sidecars to the exact render arrays (spans, kind, joinBefore, owner/local row).
- wrapTextWithAnsiWithSelection runs the SAME wrap traversal and records exact dropped-whitespace joins and copyable cell spans without changing emitted strings.
- Text and Markdown attach provenance through padding/prefix composition and preserve it in their existing caches; Container composes child provenance only with hard independent boundaries.
- ScrollViewOptions.selectionCopy='logical' is the single opt-in; only the host fullscreen transcript view sets it.
- TuiAltScreen keeps its existing selection range/highlight/clipboard owner, captures the committed opt-in document at press time, validates the selected occurrence (including a zero-width press and OSC 8 destination), resolves the document row from the committed layout, and extracts with a neighboring-fragment boundary reducer.
- X024/X074 remain the fallback for non-opt-in and unmarked/legacy/image rows; X068 overlay extraction is untouched.
- wrapSingleLine's first copyable-row join never lets a dropped overwide whitespace token swallow the logical boundary: an ANSI-wrapped deep indent keeps the hard newline plus omitted indentation on a continuation line, the hard first-line boundary stays undefined, and a first copyable row after an excluded prefix still consumes the copyable gap after it (also fixes the Text renderedRecords initialJoin path).

#### Dependency map

**Vendor internal**
- The sidecar is a WeakMap keyed by the exact render array; it has no strong map, timer, session cache or enumerable property.
- wrapTextWithAnsi keeps its emitted strings and ANSI/X021 behavior unchanged; provenance is only computed for participating producers.
- Text/Markdown render caches store the sidecar with the same lifecycle as their rows; proof renders never write the normal cache.
- TuiAltScreen remains the only alt-screen selection/clipboard owner; the sidecar is read only through its existing extraction sink.
- Audit note: The fork traversal, cache keys and selection state machine are not duplicated. X024 legacy extraction is retained for non-opt-in rows.

**Inheritance / structural**
- Component.render(width): string[] and the Component interface are unchanged; third-party components need no new method.
- ScrollView inherits Container and only adds an internal read-only opt-in; TuiAltScreen selection subclasses keep the inherited range.
- Audit note: No structural subclass or component contract was replaced.

**Host**
- src/tui-app.ts sets the single opt-in on this.fullscreenScroll and declares per-row prefixes for its known transcript producers (Markdown/bullet, user bubble, Thinking, Context, folded/expanded tool cards, shell/read/search/diff/PTC, workflow, chrome rows).
- src/tui/components/transcript-leaves.ts forwards/shifts child provenance for the gutter, bullet, user bubble, spacer and focus padding.
- src/tui/components/transcript/** carries provenance through context rows, shared-definition prefixes, visual-assistant composition, search highlighting, chart and compact previews.
- src/client/clipboard/copy.ts is unchanged: the existing Client-local policy still receives the final string.
- Audit note: The host transcript is the only intended consumer; other ScrollViews and the Regular/Main surface keep their existing copy semantics.

**Public / extension**
- The new metadata functions/types are exported only through the private fork entry for host composition; no root extension/SDK/public API is added.
- Third-party components that return plain string[] stay legacy and are never forced to adopt the sidecar.
- Audit note: No public extension contract changes.

**Behavioral coupling**
- Same painted rows from a soft wrap and a hard newline copy their real separator; multiple dropped spaces are restored exactly.
- Text padding, role bullets/bubble background, known tool/read/search prefixes and gutters, layout rows and continuation indents are excluded; real leading/interior/trailing content cells, code indentation, visible activity headers and visible fold markers survive as their own hard rows.
- Markdown lists/quotes/code/tables keep their semantic markers and visible structure; hidden href/markup, hidden folded tails and media protocols are never invented.
- A logical selection is valid across pure scroll and appends outside the selected range; a resize, reflow, owner replacement, content rewrite or removed view refuses the stale range before read/paint.
- Non-opt-in ScrollViews, the X068 overlay selection, image/SIXEL rows and legacy/unmarked rows keep the historical physical-row contract.
- Audit note: Covered by the fork provenance/AltScreen tests and the real TuiApp fullscreen selection journey; real-terminal copy reception is a separate qualification item.

#### Guarding tests

- packages/pi-tui/test/wrap-ansi.test.ts: X081 wrap provenance (soft/hard, multi-space, long URL, whitespace-only cells, prefix-filtered joins, blank line)
- packages/pi-tui/test/tui-alt-screen.test.ts: X081 logical selection (word/line, padding, hard/blank, prefix-only endpoint, Unicode/soft joins, stale range, same-cell/moved OSC8, focus-out, non-opt-in scope)
- test/tui/fullscreen-transcript-selection.vitest.ts: real TuiApp logical copy across Markdown/user/tool/read/search/local-shell/diff/PTC/Context/Workflow/Thinking/visual/pending/presets/resize (including Context carry, labeled summary, SVG text fallback and visible diff truncation)
- test/extension/long-user-disclosure.vitest.ts: folded/expanded long-user logical payload and press-time painted-frame fence
- test/tui/diff.vitest.ts: anchored diff gutter measured from the actual producer prefix
- packages/pi-tui/test/wrap-ansi.test.ts: X081 — a dropped overwide ANSI/plain leading whitespace run keeps the logical newline and omitted indentation; the hard first line stays undefined; a first copyable row after an excluded prefix keeps its copyable gap
- packages/pi-tui/test/tui-alt-screen.test.ts: X081 — logical copy keeps the hard newline for an ANSI-styled deep indent and between independently rendered Text records; a first-line overwide ANSI indent never leaks as a join

#### Upstream comparison

- Baseline: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Semantic equivalence: `NO`
- Reference snapshot: `earendil-works/pi@145f6b3a1f9239e82e587ad60a17290227ae1b55`
- Relevant upstream files:
- packages/tui/src/tui-alt-screen.ts
- packages/tui/src/utils.ts
- packages/tui/src/components/text.ts
- packages/tui/src/components/markdown.ts
- Relevant issues/PRs:
- https://github.com/earendil-works/pi/issues/8019
- https://github.com/earendil-works/pi/pull/7721
- https://github.com/earendil-works/pi/pull/8407
- Remaining semantic delta: Pinned upstream copies flattened physical rows and has no logical row provenance, so a soft wrap, a hard newline and dropped whitespace are indistinguishable after rendering. Upstream proposals (sidecar/custom wrapping/APC markers) are unmerged. The fork adds an opt-in WeakMap sidecar consumed only by the host transcript ScrollView; upstream behavior is unchanged for every other consumer.

#### Retirement conditions

- Retire only if upstream ships an equivalent logical-row provenance contract that the host can consume without a custom wrapper and the complete transcript producer coverage can migrate one-for-one.
- Retirement must rerun the fork provenance/AltScreen tests, the real TuiApp fullscreen selection journey, and the real-terminal copy reception qualification.

#### Replacement mapping

- None recorded.

#### Retirement evidence

- None recorded.

#### Audit record

- Scope: `vendor-internal`, `inheritance-structural`, `host`, `public-extension`, `behavioral`, `tests`
- Notes: Implemented against pinned upstream f9a26365568127461c47a07a37dcb42c140a3ac5. Emitted wrap/render strings and existing caches are unchanged; new behavior is opt-in at one host ScrollView and covered at both fork and real product levels. 2026-12-25 batch 09: fixed takeJoin() dropping capture.firstRowJoin when a dropped overwide ANSI-wrapped indent populated pendingJoin before the first copyable row.
