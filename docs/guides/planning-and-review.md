# Planning and code review guide

This guide is the single owner for engineering investigation, executable planning, authority/lifecycle design, plan-drift correction, independent code review, repair guidance, and PR/stage closure in `dsh-pi-tui`.

- General repo rules & read triggers → [../../AGENTS.md](../../AGENTS.md)
- Documentation policy & unique owner index → [../README.md](../README.md)
- Test types, evidence standards & anti-patterns → [./testing.md](./testing.md)
- TSP-specific design & real-client acceptance → [./tsp-design.md](./tsp-design.md)

---

## 1. Planning entry, baseline, and deliverable

- Pass the `AGENTS.md` read gate before substantive investigation or planning. The planner owns feasibility, necessity, every load-bearing decision, and a credible proof path.
- **Necessity before correctness**: compare deletion, reduction, reuse, and minimum necessary addition before freezing a plan. An executable plan is a binding contract — not a brainstorm, incidental source shape, or delegation of unresolved architecture to an implementer.
- **Research/design proposals are NOT production authorization.**
- **Substantial plans fix**: exact repo/branch/SHA, DSH release or Source baseline and pinned versions, accepted contracts/amendments, goal/stage, prerequisites, `Must / Must-not / Deferred / Non-goals`, verified facts, fixed decisions, relevant authority/lifecycle/composition/locality, ordered semantic slices, behavioral acceptance + proof paths (per [./testing.md](./testing.md)), documentation disposition, and `STOP`/closure conditions. Never silently mix baselines.
- **Behavioral acceptance** names: supported input, actual authority, observable outcome, proof type/owner, and relevant negative or recovery path (e.g., *a real Remote Settings write reaches Host authority, commits B, authoritative reread returns B, and Client reflects B; no optimistic success*).
- **Verbatim source grounding**: every symbol, callback, and `file:line` cited in an executable plan MUST be read verbatim from the current baseline (no invented helpers or black-box routing phrases); trace each read, write, live-ingress, and teardown path to its concrete entry, writer fence, live data source, and disposal order.
- **Pre-handoff consistency & assertion audit**: whenever a plan adds state fields, list items, or changes rendered format/copy, verify every reset bypass, navigation branch (including `Home`/`End`), and scroll-offset calculation against live source, and scan `test/` to register existing literal/regex assertions that will intentionally change. Before handing off, re-read all slices against every frozen constraint to confirm critical arguments/branches are concrete and free of cross-slice contradictions.

### Context recovery and handoff

- Recover only what is actually load-bearing: latest applicable handoff (if any), active accepted plan/amendments, actual `HEAD`/PR state, binding Owner decisions, and direct prerequisites' surviving contracts.
- **Do not** recursively trawl closed stages, superseded plans, or historical logs by association. Identify the concrete current question first, read newly applicable originals in full, and stop once current goal, contracts, baseline, open obligations, and next action are clear.
- **Post-compaction recovery**: treat a compaction summary strictly as an index, never as ground truth. Do **not** re-read already-completed/committed work (trust landed commits/artifacts to preserve context); perform targeted, minimal-slice verbatim reads only on currently unfinished work and exact `file:line` seams being edited or closed next, verifying no active module or constraint was dropped during compression.
- A handoff states: active plan/ref, required references and why, actual progress (verified vs reported), open decisions/obligations, direct dependencies, and next action — using the existing carrier (PR/Issue/conversation), never a new ledger. Handoff is not Review or Stage Closure.

---

## 2. Facts, authority, and `UNKNOWN` dispositions

- Distinguish **FACT** (direct verified source/contract/observation), **INFERENCE** (reasoned, not observed), **DECISION** (project choice), and **UNKNOWN** (unresolved material fact). Never present `INFERENCE` or `UNKNOWN` as `FACT`. Requalify assumptions after relevant upstream releases.
- Separate **normative authority** (Owner decisions, repo hard gates, accepted scope/contracts/acceptance) from **factual authority** (pinned upstream, live code, real runtime observations). Accepted plans bind obligations, not technical truth — if factual authority contradicts a plan, `STOP` assumption-driven work and amend under [§5 Plan drift and anti-patch convergence](#plan-drift-and-anti-patch-convergence).
- Planners autonomously resolve load-bearing `UNKNOWN`s via lawful source/contract inspection and bounded probes; never ask the Owner to guess facts.

| Disposition | Meaning |
| --- | --- |
| `RESEARCH_REQUIRED` | Internal continuation; not a finished implementation deliverable. |
| `RESOLVED` | Decisive evidence or decision incorporated. |
| `READY_FOR_IMPLEMENTATION` | Design, acceptance, Owner decisions, and proof path are fixed; only ordinary final verification remains. |
| `READY_FOR_IMPLEMENTATION + ENTRY_GATE_REQUIRED` | Only the deterministic factual gate in §4 remains. |
| `SPIKE_REQUIRED` | Required evidence cannot be obtained within current authorization and no deterministic entry qualifies; deliver an executable research batch (not production authorization). |
| `BLOCKED` / Owner decision | Unresolvable material fact, permission, environment, or product tradeoff; state evidence, attempted recovery, affected work, and **one** recommended action; finish independent work first. |

---

## 3. Authority, lifecycle, and event admission

- **One durable authority per fact.** For material state/capability, identify semantic, lifecycle, composition, durability, currentness, and presentation owners, locality (`CLIENT_LOCAL`, `HOST_OWNED`, `SPLIT`, `GENERATED_CLIENT_REMOTE`), real consumers, authoritative input provenance, and forbidden substitutes (unions, caches, summaries, projections).
- **Shared primitives**: a shared primitive MUST answer the exact semantic question of **every** real caller, not merely centralize code. Trace source, semantic question, derived lookalikes, and all callers.
- **Subject/mode expansion audit**: when adding a new display subject, secondary view, or mode, exhaustively enumerate callers (`verified/total`, never sample by feature keyword alone) across both explicit discriminators and implicit single-subject state (activity/busy/exit flags, factory-injected scopes/writer fences, and live ingress subscriptions).
- **Business responsibility vs local handles**: across async admission, cancel, teardown, reconnect, generation changes, callbacks, or concurrent owners, separate business responsibility from local Promise/request, channel, and view. Specify single owner, admission + exact identity, live/terminal authority, ordering, currentness, non-terminal signals, unknown-state retention/refusal, and safe release/retry/reconnect/reattach.
- **Terminal predicates**: a terminal predicate MUST prove business responsibility ended — local settlement, channel death, `idle`, or absence from a pending list can accompany claim, transfer, or replacement. Verify both **safety** (unproven work stays fenced) and **liveness** (proven terminal work recovers). **MUST NOT** add a second state machine, guessed timers, or speculative fallbacks; if official facts cannot distinguish outcomes, `STOP` for authority/Owner resolution.
- **Event-driven decisions**: trace legitimate producers and sibling operations, emission ordering relative to mutation/claim, identity reuse, replacement/requeue/transfer, reentrancy, and correlated authoritative post-state. Microtasks/timers alone never prove termination; a missing official discriminator is a contract gap, not permission to invent provenance. Check symmetric entry/exit paths (subscribe/dispose, open/close, Off→On, disconnect/reconnect).
- **Generated Client/Remote & composition**: preserve prototype-accessor namespace identity, receiver binding, official lifecycle, and a single assembly owner per runtime graph; reuse base-owned services. Never spread/rebuild without proof or replace generated lifecycle with structural fakes.
- **Reentrant boundaries**: commit necessary state *before* any plugin/hook/event/overlay/Cordis callback that may run synchronously, and never overwrite newer state on return. Generation-sensitive commits MUST re-check generation after every `await` unless stronger serialization is proven.

### Surface reachability and PiTui Fullscreen interaction

- Classify user-facing states: `SURFACE_REACHABLE`, `PROJECTION_ONLY`, `TRANSIENT`, `FORBIDDEN_CONCURRENT_STATE`. Never weaken modal/focus/input ownership or invent user routes to forbidden states.
- For additions or material changes to PiTui Fullscreen/AltScreen interactions (including non-mouse changes to handlers, hosted/nested editors, pickers, Settings, dialogs, action hints), walk [../architecture/overlay-focus.md](../architecture/overlay-focus.md) §7 and [../architecture/design-language.md](../architecture/design-language.md) §8, and include a compact per-surface `ALTSCREEN_MOUSE_COVERAGE` disposition: `REQUIRED | LIMITED_BY_CONTRACT | NOT_APPLICABLE` + reason, painted action → pointer target (or valid inert/key-only exception), pointer-only journey (entry/select/edit/confirm/commit and cancel/back/close + Esc ladder), shared keyboard/pointer admission, stale/resize/modal/disabled paths, and proof type.
- **Red-lines**: no hidden keyboard commit/exit to cover a promised pointer journey; no text scanning to implement mouse; Regular/Main no-application-pointer semantics preserved; TSP native uses [../tsp/foundation.md](../tsp/foundation.md), not cell maps.

---

## 4. Spikes and deterministic implementation entry

- Use the cheapest sufficient source/contract/runtime evidence first; never turn ordinary candidate regression into a Spike.
- Batch foreseeable related experiments into **one** executable Spike with baseline, prerequisites, target, procedure/command, independent claims, controls, observations, validity/pass/fail predicates, ordering, outputs, recovery, `STOP`, and decision questions. No reassurance experiments or Cartesian matrices.
- A deterministic `ENTRY_GATE_REQUIRED` is admissible **only** when design, authority, lifecycle, scope, acceptance, Owner decisions, and implementation/proof seams are already fixed, with only a bounded factual check pending:

```text
ENTRY_GATE_REQUIRED: pending fact, exact baseline, existing evidence
Probe: target, procedure, observation, controls
Path A: objective positive predicate -> fixed implementation + proof
Path B (only if justified): valid negative predicate -> fixed equivalent implementation + proof
STOP: invalid/inconclusive result, missing environment, drift, or no qualified path
Common contract: unchanged invariants, acceptance, Owner gates
```

- Predicates MUST be mutually exclusive (or have explicit precedence). Timeout or a failed control is **never** negative capability proof. Execute the gate before affected production edits, record the result, and take the one fixed path. Final candidate proof is still required.

---

## 5. Semantic slicing, downstream admission, and plan drift

### Slicing and downstream admission

- Slice by independently correct **semantic closure**: one ownership move with its adapter/composition, behavioral proof, and docs disposition. Do not bundle unrelated moves that merely touch the same file, split inseparable contracts into unsafe intermediates, or defer foreseeable necessary complexity as "cleanup".
- Require predecessor closure only for actual material dependencies or explicit accepted constraints. Missing closure records on unrelated obligations are neither automatic blockers nor `PASS`.

### Plan drift and anti-patch convergence

- Classify changes accurately:
  - **Targeted note**: minor non-semantic implementation clarification or contract-preserving redundant test retirement.
  - **Evidence-only correction**: fixing a claim/SHA/verification record with zero code/test/contract delta.
  - **Explicit accepted amendment (`STOP` + Owner adjudication before affected edits)**: any change to authority, ownership, lifecycle, public contract, explicit mandatory Owner acceptance, stage boundary, or repository hard governance.
- **Critical red-line — hidden semantic changes**: changing a shared primitive's meaning, **terminal predicate**, precedence, authoritative input, release/retention, subscription, event interpretation, or caller contract is a **semantic change even when public exports and TypeScript signatures are unchanged**. You **MUST** reopen the accepted lifecycle contract, audit all affected production callers/producers/symmetric paths, invalidate prior bypassed evidence, and require decisive new proof under [./testing.md](./testing.md). Never bury semantic changes in a review comment, commit message, test workaround, or TODO.
- **Anti-patch convergence**: the first proven necessity or design defect triggers root correction. Repeated manifestations, growing flags/defenses/diagnostics, test-repair-dominated loops, or broken assumptions signal reassessment — **STOP** prescribing per-branch patches, reopen the contract and source, compare deletion/reduction/reuse, and issue **one** coherent superseding correction.
- **Mandatory `STOP` triggers** (stop affected work, diagnose/recover, never patch around): incomplete read gate, authority conflict, duplicate durable owners, unavailable proof for required success, fake/real topology mismatch, stale primitive evidence, unproven terminal release, incompatible event meanings, invalid entry gate, changed baseline, unjustified new public API, stage-boundary drift, or a requirement violating `docs/README.md`.

### Documentation disposition

- Apply [../README.md](../README.md) (`default to no new or expanded docs/`). For substantial plans record: `NO_REPO_DOC_UPDATE` (default when contracts stay accurate), `DURABLE_CONTRACT_UPDATE` (exact indexed owner + smallest in-place edit), or `STOP_OWNER_REQUIRED` (conflict with `docs/README.md`).
- **Forbidden**: silently relocating or omitting a mandatory but policy-violating deliverable; report the exact conflict, violated rule, current owner, and one compliant recommendation, then wait for explicit Owner adjudication.

---

## 6. Independent code review

Ordinary executor self-checks, running tests, or read-only handoff summaries are **NOT** independent Code Review. No review verdict authorizes edits, push, merge, or release.

### Review entry and full-change coverage

1. Pass the `AGENTS.md` read gate and execute [§7 `REVIEW_ROUND_GATE`](#7-review_round_gate-every-review-round) on **every** round (first, incremental, evidence-only, and final).
2. Identify exact base and current `HEAD`. Read every changed hunk, surrounding code, real callers/callees, tests, and owning contracts. For incremental rounds compare last actually reviewed state → current `HEAD` (never an invented delta).
3. Judge **necessity and accepted design first** (reopening plan/amendments and verifying proof feasibility), then correctness, system contracts, and acceptance. Reviewers own the facts and cost of requested changes — withdraw invalid demands rather than enforcing them.
4. Before final approval, perform a **whole-PR independent issue-class second pass** beyond already-found roots (without expanding into unrelated subsystem audits). **Change perspective instead of repeating the first pass's forward contract walk**: audit every call site of helpers that collapse failure/timeout/preemption into weak returns (`[]`, `undefined`, `false`, `null`); run single-step fault injection on multi-step external calls; trace destructive target IDs (`close`/`kill`/`delete`/`replace`) backward to prove main-session or anchor IDs can never enter the target set; and walk concurrency interleavings (render/callbacks × `await` suspension points × live settings/host switches × `dispose`) plus failure branches absent from tests.

### Root expansion, self-challenge, and review-fix semantics

- **Root expansion**: every credible finding triggers checking the broken assumption/primitive across real inputs, callers, producers, sibling implementations, and symmetric transitions. Group manifestations by root cause; never prescribe one patch per branch.
- **Self-challenge before publishing**: Is the failure real and reachable? Is the contract still necessary? Is there a simpler fix? Could existing proof already suffice? Would a conforming refactor fail? Could a broken implementation pass? Never hand unresolved design choices back to the Executor, and never demand runtime repro for every source-proven defect (nor waive required real verification).
- **Review fix = new semantic delta**: a review fix is not privileged code. If it alters shared meaning, authority, identity, currentness, routing, lifecycle commit, or error taxonomy, reopen the new contract, audit all callers/siblings, invalidate bypassed prior evidence, and require appropriate requalification. When fixing a point defect, sweep same-root-cause sibling consumers rather than patching only the cited call site.
- **High-frequency authority/evidence traps to actively catch**:
  - `union contains name != owns name`
  - `failed operation != unsupported`
  - `soft-fail [] / undefined / false != authoritative empty or absent` (never feed swallowed failures into write/delete/replace/set-diff logic, or fold internal preemption / epoch rollover — including A→B→A — into genuine absence)
  - `all-green multi-step test != single-step failure safety` (inject failure, timeout, bad output, and cancellation at each sequential external step independently, and prove destructive target handles cannot alias main-session or anchor IDs)
  - `empty diff != authoritative no-op`
  - `numeric 0 != authoritative 0`
  - `connection generation != Session binding`
  - `line-level claim != namespace ownership`
  - `mocked core dependency unit test != real source → decision → sink proof`
  - `mise run check green != feature/runtime/release proof`
  - `green CI / merged PR != Stage Closure`
  - `retained reference != live ingress subscription`
  - `main-session activity/busy flag != displayed-subject activity`
  - `stubbed router/host callback != verified bootstrap/assembly wiring` (audit every test stub to confirm no production admission/routing predicate—such as `bootstrap.ts` wiring—was bypassed)
  - `durable snapshot refold != ephemeral preview reset` (every `rehydrate`/refold path that replaces durable transcript state must atomically reset or rebuild its surface's ephemeral/streaming preview maps inside `commit`, symmetrically across main/viewer/side surfaces)

### Finding severity, admission, and lifecycle

Only report concrete failures or violated contracts. Separate **Severity** (impact) from **Merge status** (`BLOCKER` vs `NON-BLOCKER` per current PR obligation):

| Severity | Meaning |
| --- | --- |
| **P0** | Catastrophic integrity, security, data corruption, or release safety failure |
| **P1** | Major correctness, authority, ownership, lifecycle, or visible semantic violation |
| **P2** | Bounded correctness, contract, recovery, qualification, or evidence defect |
| **P3** | Low-risk robustness, maintenance, diagnostic, or evidence clarity issue |

- Distinguish production defect, test defect, invalid/overstated evidence, defective plan/acceptance, and environment limit. Missing proof is not proof of a product defect. A test defect blocks only if required independent detection/qualification is lost or false, or an accepted contract is violated — style preferences are never blockers. Report genuine out-of-scope issues separately without expanding PR scope.
- Each finding includes: severity + blocker status, exact file/line or evidence, trigger, concrete failure, root cause, affected scope, and minimal verified closure condition. Close only when root + siblings are resolved and surviving invariants hold.
- **Documentation review**: apply the **source-derivability check** — reject implementation details readable directly from code/types/tests (sink into nearby *why* comments, tests, or PR descriptions) and prefer in-place updates over append-only patches. Hard `docs/README.md` violations are merge blockers.

### Evidence-only rounds

- When a finding only requires recording an already-verified fact (e.g., adding a verified commit SHA or evidence note in a PR description/comment) with **zero code, test, contract, or `HEAD` delta**, treat it as an **evidence-only round**: update the carrier directly, run the lightweight `REVIEW_ROUND_GATE` check on the evidence delta, and **do not** trigger incremental inner re-review or re-run test suites/CI. If the update reveals invalid evidence or introduces any code/contract delta, full incremental review applies.

---

## 7. `REVIEW_ROUND_GATE` (every review round)

**MUST / STOP.** Reopen this section at the start of every formal review round:

1. **Context check**: confirm read gate, current versions, actual base/prior-reviewed state → current `HEAD` delta (or evidence delta for evidence-only rounds), prior findings AND instructions, and active plan/amendments. If prior state is missing, reconstruct cumulative review.
2. **Integrated pre-publication judgment**:
   - Are current and prior requirements (code, tests, facilities, docs) actually necessary?
   - Are real root causes and sibling/symmetric paths covered?
   - Is [./testing.md](./testing.md) evidence valid, non-bypassed, and cost-justified?
   - Are blocker scope, minimal closure, and PR vs stage vs Owner obligations cleanly separated?
   - Have repeated patch loops or drift been stopped and corrected under §5?
3. **Round disposition**:
   - `RELOAD_REQUIRED`: restore missing actual context before judging.
   - `CORRECTION_REQUIRED`: stop the patch loop; perform reviewer-owned root investigation/plan correction with one superseding instruction.
   - `BLOCKED`: unresolvable material fact/permission/Owner decision after recovery (state exact impact + one recommended action).
   - `PASS`: round reading, delta, and publication judgments are valid (not automatic PR approval).
4. **Compact receipt** (in existing response/PR, no extra ledger): read-gate basis, review cut + accepted scope, disposition, concrete basis, and remaining closure/supersession/`STOP` items.

---

## 8. PR approval vs stage closure

- **PR Approval**: intended PR scope complete, necessary and correct, all blocking findings closed, required PR-level gates satisfied on **current `HEAD`**, whole-PR second pass completed. Report exact reviewed `HEAD`, verified scope, closed findings, root/symmetric proof, CI status, and any limits/deferrals separately. Never use earlier-`HEAD` checks to claim current `HEAD` is green.
- **Stage Closure (distinct independent verdict)**: reopen the original accepted plan and all effective amendments; reconcile every surviving `Must / Must-not`, acceptance criterion, and Owner gate across `CONTRACT`, `IMPLEMENTATION`, `QUALIFICATION`, and `SURFACE/REACHABILITY`; verify durable-owner doc updates, closure-`HEAD` broad gates, valid positive/negative evidence per [./testing.md](./testing.md), and TSP Owner visual acceptance where applicable.
- Resolve every live obligation as `DONE`, `DEFERRED_WITH_OWNER` (with authority, owner, and re-entry trigger), `N/A_WITH_REASON`, or `BLOCKED`. Never revive retired obligations or self-waive defective mandatory requirements.
- **Red-line**: a merged PR, green CI, or zero findings does **NOT** automatically close a stage (and a PR may be mergeable while its stage remains open unless an explicit gate binds them).
