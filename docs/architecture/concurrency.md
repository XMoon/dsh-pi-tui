# Session ownership and safety

Session writer ownership has exactly two layers on the master baseline:

1. **Host writer ownership (cross-process)** — DSH's `SessionHandle` +
   `SessionWriteLease` (a kernel flock on `session.lock`) is the sole
   cross-process authority for who may write a session. One process-owned
   surface per session is guaranteed by DSH authority; the TUI adds no
   second persistence/artifact-level owner lock.
2. **TUI local coordination (in-process)** — `SessionTransitionGate`,
   `SessionOperationBarrier`, and generation/stale fences keep the TUI's
   own surface consistent while it switches sessions.

The [session ownership core](../../src/app/session/ownership-core.ts) owns the
current owner, generation, navigation epoch, transition gate, operation barrier
and owner-release ledger. The bound session runtime coordinates commit and
retirement through consumer-owned ports. The runner retains surface providers;
the Remote adapter owns Client reference retirement.

## Host writer ownership: DSH SessionHandle + SessionWriteLease

dsh sessions cannot be shared across processes. Two dsh processes (TUI +
web, or two TUIs) holding one session each number events from their own
in-memory log length, so both can mint the same `seq` and corrupt the log
at the `session/end-seed` marker. DSH closes the OPEN path itself:
`agents.create` / `agents.resume` return a `SessionHandle` whose
`dispose()` is the structured teardown of the persistence writer, and the
kernel-flock `SessionWriteLease` (on `session.lock`) is the cross-process
writer authority. A competing opener is refused with
`SessionAlreadyOwnedError`; the TUI surfaces that refusal and leaves the
session untouched — no pin, no retry, no fallback.

The TUI therefore performs NO TUI-side lock bookkeeping: no `owner.lock`
file, no pid/starttime stale takeover, no lease/cooling verifier, no
PINNED quarantine, no manual lock recovery. A clean exit needs no lock
release — the DSH session teardown releases the lease. The TUI's physical
owner.lock / lease / cooling / PINNED stack is removed legacy.

## DSH Session persistence and v2 event planes

The TUI leaves durable format generation to DSH (Session V2/V3 per the runtime)
while keeping its two Session v2 event planes distinct:

- durable `assistant/message` is the surface settlement; durable
  `assistant/attempt` is non-surface attempt evidence that may be projected as
  interrupted UI evidence but never as a model-visible message;
- transient `agent/assistant-stream` carries live deltas and controls before
  durable settlement, and is not used as a second persistence format. Its
  `block-end` control carries the completed content block; the TUI replaces
  that block index in the live projection rather than appending a duplicate.

The session picker consumes the semantic list and zero-I/O projection-cache
seams only. It never observes a cold Session merely to fill a label and never
triggers historical migration; DSH persistence owns migration when an explicit
resume opens the Session.

### The field-observed worst shape

Without the open-time refusal, the worst corruption shape unfolds
silently:

1. Process A opens session S and is mid-turn (an open `step/start` is the
   last event, A's in-memory seq is `n+1`).
2. Process B opens S. dsh's persistence `prepare` sees the open turn and
   **synthesizes interrupted-turn closers into the shared log** (`step/end`,
   `turn/end interrupted`, then the constructor's `session/end-seed`), all
   appended to the file at seqs `n+1…n+3`.
3. B's in-memory log is now `n+4` — it MATCHES the file, so B proceeds. A,
   meanwhile, still holds seq `n+1` in memory and keeps appending
   `assistant/chunk` at seq `n+1` — colliding with B's synthesized events
   and corrupting the log. No post-open check can catch this: B's memory
   equals the file from its very first write.

The DSH `SessionWriteLease` closes the OPEN path so the scenario never
starts: the second opener's `resume` is refused with
`SessionAlreadyOwnedError` before any persistence work happens.

## TUI local coordination

The DSH lease protects the session FILE from cross-process writers. A
separate hazard is IN-PROCESS interleaving between the TUI's own
transition paths — `/new`, `/fork`, `/rewind`, `/sessions` switch/open
and the first-session creation. Before the gate, two such workflows could
overlap across their awaits:

- a fork child can be published while the visible surface moves; publication
  is not rolled back because the persisted child is authoritative. A stale
  adoption releases its Client reference; a later selection can open the child;
- a rewind adoption's identity check could pass, then yield across the
  old-owner retirement await, letting a concurrent switch land and later be
  overwritten by the first continuation. The adoption critical section now
  rechecks the navigation identity under the gate.

### SessionTransitionGate — one transition at a time

`src/app/session/transition-gate.ts` is a **process-local single-writer queue**: ordinary
session transitions run inside `SessionTransitionGate.run`, held from BEFORE
the child create or open until the transaction settles. Host fork
dispatch is intentionally outside this destructive transition queue; only a
known-current fork adoption enters the gate for the visible handoff and
old-owner retirement. Tasks are strictly FIFO; a rejected task fails its own
caller and never blocks the queue; re-entering the gate from inside a task
is refused loudly (AsyncLocalStorage detects it — re-entry would deadlock
the queue). The runner exposes the gate as `runner.withSessionTransition(task)`
(the user-navigation admission is `SessionRuntime.withNavigation`, entered
through the same gate).

On top of the gate, ordinary session transitions share ONE transaction shape
(`runner.transitionTo`), whose phase order — fixed in `src/app/session/transition.ts`
(`runTransitionTo`, exercised through the Session runtime) — is the whole point:

1. ADMISSION — capture the navigation scope, freeze new writers and drain
   admitted Client writers. Navigation does not stop or wait for a Host Turn.
2. ALL TUI-owned preflight (preset/composition/stale checks) precedes dispatch.
3. CREATE/OPEN the target once. A pre-publication rejection leaves the old
   Session current; known Host publication is never rolled back, and an
   indeterminate outcome is not replayed.
4. COMMIT — a synchronous critical section: the generation reset runs BEFORE
   the new owner is published (`runOrdinaryCommit`, `src/app/session/commit-order.ts`),
   with no awaits between its steps.
5. RETIRE — release the replaced Client reference, then initialize the committed
   target's live surface and catalog without waiting for Host idle. A failure
   after publication does not roll back the committed child.

### Actual-id create adoption and exact-binding reuse

Remote explicit New may not know the child identity before dispatch. Its
transition target therefore carries no candidate-owned opening id: the official
create's returned identity is retained first and becomes the only committed
Session id. The original capture/lifetime/scope is rechecked immediately before
owner mapping and again after the synchronous wrapper transfer. A stale,
untransferred acquisition is released without publication; a stale transferred
current wrapper is left to its normal owner retirement. A pre-dispatch
read/refusal creates nothing; a dispatched unknown outcome is never replayed.

The authorized result has exactly three commit shapes. The same exact
`SessionOwnerRef` keeps the current generation, surface, draft, attachments,
recall and ingress; deferred recalls restore as non-replacement, no opening
journal or switch report starts, and the existing live catalog refresh still
runs. A different binding — including the same Session string with a new binding
object — opens the actual returned identity before publication and follows the
ordinary publish-new-before-release-old order. With no old owner, first
publication commits owner and completion before the generation bump/init, never
waits for the target Host Turn to become idle, and preserves the sessionless
draft and staged references. Only a real owner replacement clears outgoing
unpinned stores. On Remote, normal public launch activation, explicit chooser
Use/Verify, and a first session-required input share this actual-id first-owner
transaction (bound to the commit-time scope) and require both live hydration
and an applied live catalog on the same transport generation before reporting
ready. Post-commit readiness failure leaves the committed owner standing as
degraded until a current live refresh (`/reload` or live invalidation) or a
new explicit Session switch confirms a ready owner, without replaying rejected
input or issuing a second create. Known-published or indeterminate create
failures block implicit retries until an explicit Use or committed navigation.

### Fork dispatch and adoption

`/fork` and `/rewind` capture the source identity and navigation epoch and
dispatch the semantic Host fork without waiting for idle or entering the
transition gate. The pending-fork ledger covers dispatch and adoption. The
Host boundary fixes the completed-turn cut at admission.

The runner rechecks the captured identity when the child settles. A newer
navigation leaves the visible surface unchanged and releases any unadopted
Client reference, without rolling back Host publication. A current adoption
enters the gate, publishes the new owner, restores rewind draft state and
releases the replaced reference before initializing the live surface/catalog.
Cleanup waits for pending forks before retiring the current Client owner.

A rejected `create`/`open` is handled WITHOUT any publication-phase
inference: the old session simply stays current and the user may retry.

The barrier protects Client writes while a Session transition is in progress:

- An admitted writer drains before the transition body runs; it never re-reads
  the transition gate mid-sweep (the writer-first contract).
- A writer that STARTS while a transition already holds the barrier is refused
  by the barrier itself (`TransitionInProgressError`), restores/keeps the
  draft, the invocation line or the shell card, and notifies "a session
  transition is in progress". This is the only gate-based refusal for a
  semantic write; there is no automatic retry.
- Submission re-validation (owner reference + session generation) covers the
  window AFTER the transition commits.

The legacy `SessionTransitionGate.busy` pre-read survives ONLY as the
attachment-intake UX fence (`sessionTransitionPending()`); no semantic writer
re-reads it. The `/model` open/sessionless-apply admission does NOT read
`busy`: it uses the COMPLETE navigation-pending observation
(`gate.pending` — accepted intents held in the pre-gate Workspace preflight
plus queued/executing tasks — together with `barrier.inTransition`), because an
accepted sessionless `/new` can be held before the gate ever starts. The live
`/preset` swap (the official
`agentPresets.select` blank check + recompose transaction + durable
`agent-preset/selected` commit) likewise runs INSIDE the transition gate,
so the captured Session can never be quiesced mid-swap.

### SessionOperationBarrier — writers vs. transitions

`SessionOperationBarrier` freezes new writers for transitions and waits for
admitted writers to drain. A writer that starts while frozen is refused with
`TransitionInProgressError`. The optional navigation admission callback runs
once after the freeze and before the drain, checking currentness without
addressing a Host owner.

### Navigation ownership — leaving a Session

A user leaving a Session (`/new`, a Session-Browser selection, `/resume <id>`)
only detaches the Client view: no Host cancel, idle wait or flush. The exact
Client reference is released after synchronous publication of its replacement.
The old Host Turn continues running and persisting.

```text
UI intent captures scope → freeze writers → check currentness → drain writers
→ create/open once → synchronous publication → release replaced Client reference
→ initialize committed target surface/catalog
```

- The command captures identity synchronously before its first await or through
  a scoped browser intent. A stale capture aborts without touching a replacement.
  An unscoped picker selection captures the owner inside the gate before freeze,
  preserving FIFO selection intent.
- Failure reports the target's dispatch/publication/commit state, not a fabricated
  Host stop or rollback.
- Browsing is read-only: opening `/sessions`, bare `/resume` or `/search` never
  stops the current owner. Only an explicit target selection enters this
  admission, and a selection that resolves to the CURRENT Session is a no-op.
- Duplicate `/new`: the command registration holds a local in-flight marker,
  set in the handler's FIRST synchronous step (before its first await and
  before the transition gate) and released at the true terminal settlement.
  A second `/new` that reaches the handler while the first is in flight is
  refused before any Host create ("a fresh session is already starting"),
  never reuses the first result, and can be retried after a failure. The
  transition gate's `busy` is NOT the duplicate authority — the gate also
  serializes `/preset`, switches and fork adoption. A composer's own Submit
  FIFO + frozen surface refuse an overlapping second gesture before the
  handler (its draft is restored); the marker is the admission for every other
  caller (the Host command plane / another surface) and for the registration
  entry itself.

### SessionRuntime.withWriter — the writer-admission owner

Every TUI-owned session writer enters the barrier through the BOUND session
runtime (`src/app/session/runtime.ts`, `SessionRuntime.withWriter(scope, task)`).
This is the ONE writer-admission owner: the package entry and the composition
root (`src/app/bootstrap.ts`) hold no direct `barrier.runWriter` call. No semantic writer re-checks the transition gate
AFTER it was admitted: the submission-facing entrypoints (plain prompt, busy
delivery, steer, queue pull-back, `HostCommandPort` submission, shell submit)
admit through the bound runtime and, once admitted, carry only the
surface-lifetime fence — an admitted writer is never truncated by a waiting
transition. Reading `transitionGate.busy` is therefore NOT a writer-admission
mechanism at all, and it has exactly ONE production UX reader: the
attachment-intake fence (`sessionTransitionPending()`,
`src/tui/commands/artifacts.ts`), which refuses to START a read. The `/model`
open/sessionless-apply admission reads the COMPLETE navigation-pending
observation (accepted intents, queued/executing tasks and
`barrier.inTransition`), never `busy` alone; it refuses to OPEN a picker or ARM
a sessionless default write. Neither grants nor refuses a write. Every semantic
writer — including the `HostCommandPort` submission — admits only through the
bound runtime, and a `TransitionInProgressError` raised there is settled as a
PROVEN pre-dispatch refusal (draft restored + the transition notice), never as
a generic command failure.

- The admission is SCOPE-BOUND and a NO-YIELD section: the scope-currentness
  read (`SessionScopeAuthority.isCurrent`) and the barrier occupancy run in the
  SAME synchronous call stack — there is deliberately no `await` between them,
  so a transition started immediately after the writer returns must wait for it,
  and a stale capture cannot be overtaken by a transition that commits in a
  later microtask.
- The two refusals are DISTINCT signals and must never be conflated. A STALE
  capture (the owner/generation the scope pinned is gone) rejects with
  `SessionScopeSupersededError` (exported from `src/app/session/scope.ts`)
  BEFORE the task body runs; a writer arriving after a transition already FROZE
  the barrier keeps the barrier's own `TransitionInProgressError` (no automatic
  retry — the caller restores its draft). Collapsing them would misreport a
  stale owner as a frozen transition.
- The [submission runtime](../../src/app/submission/runtime.ts) owns write
  outcome classification and draft/queue/card settlement. The caller workflow
  owns ordering, acknowledgements, local echo, dispatch and shell card lifetime.
  All semantic writes enter through `SessionRuntime.withWriter`; writer-held
  handling belongs to the submission owner, not individual write sites.

### Control admission — Stop stays reachable during a transition

A user Stop gesture is not a session write. Busy Esc / extension
`cancel-activity` and the Task-Center selected-subagent Stop enter
`SessionOperationBarrier.runControl` (through `SessionRuntime.withControl` /
`interrupt`) instead of `runWriter`:

- a frozen navigation transition does NOT refuse the control section: the
  captured owner's turn can still be stopped while the transition is waiting
  for admitted writers to drain;
- the control section never increments the writer count, never waits for the
  transition, and never releases an ordinary writer; every ordinary writer
  keeps `withWriter` and is still refused while frozen;
- the control admission is scope-bound and NO-YIELD exactly like `withWriter`:
  the captured live scope is checked and the EXACT owner is captured in the
  same synchronous stack before the backend cancel. A stale capture rejects
  with `SessionScopeSupersededError`; the semantic `interrupt` maps that and an
  aborted runner to `cancelled` (a confirmed pre-dispatch outcome, never a
  generic `agent interrupt` ERROR). A same-id owner rollover can never address
  the newer generation;
- The explicit one-shot `SessionOwnerRetirement.cancel` addresses the exact
  borrowed `SessionFace`. It returns the shared `WriteOutcome` (`committed` /
  `rejected` / `indeterminate` / `cancelled`) without retrying an indeterminate
  result. The adapter captures the official Connection generation
  before dispatch and re-checks it together with the exact binding after the
  reply; a reply from a superseded owner or connection generation is
  `indeterminate` (the call did dispatch, so it is never a definite
  success/refusal for the current generation);
- Task-Center subagent Stop uses the same admission, while the durable
  parent/child authority and the live activity/view fences still decide which
  child may be stopped. A legitimate Stop is therefore not refused merely
  because a navigation transition froze the ordinary writers.

An admitted ordinary writer still drains before transition publication; a
control cancel cannot turn a pre-publication failure into a commit.

### Known-rejection settlement inside the held writer

The ordinary prompt's `WriteOutcome` settlement happens INSIDE the admitted
writer section: `SessionRuntime.withWriter` wraps
`withPromptAdmission → prepareMessage → isScopeCurrent → markDispatch → prompt
→ settlement`. A proven rejection (`kind: 'rejected'`, e.g. the official
`session/writer-held`) is a NORMAL terminal return from that body, not a throw:

```text
merge the submitted human text into the editor exactly once
settle the local submission echo
terminate this gesture's submit ack with the structural code
notify the refusal's own message (the centralized writer-held guidance)
return
```

Consequences that are part of the contract:

- A Session transition that arrives after the writer is admitted WAITS for the
  result AND the caller-side terminal settlement — the barrier is the
  currentness/lifecycle authority for that interval. There is therefore
  **intentionally no post-dispatch prompt currentness fence**; adding one would
  duplicate authority over a state the barrier contract excludes. The existing
  post-`prepareMessage()`/pre-dispatch fence is unchanged.
- Because the body returns normally, the reserved-submit wrapper performs no
  generic exception restore and `runOwned.onError` emits no generic
  "submission failed" wrapper. A `cancelled` outcome still throws the
  cancellation error, and an `unsupported` outcome still fails fast.
- A writer-held refusal is restored/never-auto-retried according to the proven
  pre-commit semantics: no lease takeover, no force-resume, no Direct fallback
  and no optimistic success. An indeterminate post-dispatch result keeps its
  existing settlement — the draft is NOT restored and nothing is retried.
- Remote surfaces obey the same rule at their own owner. The Remote preset
  adapter classifies only the EXACT `session/writer-held` (alongside its
  operation-specific preset refusals) as a proven rejection, keeps the official
  `details`, and uses the centralized guidance; a TRUE indeterminate typed
  `/preset <id>` records `suppressed` so the command is not restored as
  retry-ready intent. `/title` (whose official `rename` resolves the Agent
  before the title mutation) restores the typed command with the guidance and
  mutates no title.

### Write settlement

- Ordinary input uses `SessionWriter.prompt(sessionId, message, mode)`;
  `queue` and `steer` are explicit. The official Host result settles the write.
- Ctrl+S remains one operation-barrier turn. A payload-bearing draft takes
  priority and is sent alone through `prompt(..., 'steer')`; it never sweeps
  the queue. With an empty draft, it reads the `PendingInputReader` snapshot,
  selects only `placement: 'queued'`, revalidates the agent identity and
  generation, then calls `updateQueue({ kind: 'steer' })` once per occurrence in
  FIFO order. An empty-draft gesture is gated on `PendingInputSnapshot.running`;
  an idle subject is left untouched. Queue races settle per occurrence rather
  than aborting the whole sweep; missing/unavailable occurrences stop it quietly
  without replay, and a genuine or indeterminate failure never claims
  atomicity or retries.
- Alt+Up is a TUI-only recall-all extension: it calls
  `updateQueue({ kind: 'remove' })` one occurrence at a time in FIFO order,
  then stages the removed content in the editor. It is not the official in-place
  `updateQueue({ kind: 'edit' })` operation, so the recalled draft is a new
  human submission if the user sends it. Already-`steering` and `context`
  placements are not recall targets. A known partial refusal restores only
  confirmed removals; an indeterminate removal keeps every recalled
  representation for manual review and is never retried.
  If a session transition queues while the writer is in flight, visible
  reconciliation waits for its outcome: a committed transition discards the
  staged references without injecting old content, while a failed transition
  restores the appropriate confirmed or indeterminate representation in the
  original editor.
- Host command execution uses `HostCommandPort` after the runner has already
  decided that the line belongs to the Host. Cancellation-shaped adapter throws
  settle `cancelled`; other execution throws settle `indeterminate`, so the
  runner never restores or automatically retries a command whose side effect
  status is unknown. A settled command result is committed separately from the
  TUI's fallback prompt path.
- Task Center child interruption uses `SubagentPort` with the child identity
  plus the viewer's local parent-relation currentness. The rc.2 Host request
  carries only the child address; the Host authorizes that exact target, and no
  parent-authority parameter is fabricated by the TUI. The semantic writer
  hides Host cancellation knobs such as the user reason and
  inbox-preservation option.
- Continuable viewer prompts carry the runner-resolved `queue` or `steer`
  delivery from the child running state and `busyEnter` policy. The prompt
  port forwards that delivery with human provenance; it does not force every
  viewer prompt into a FIFO queue. An empty accelerated viewer submit is a
  child-scoped queue steer-all: it snapshots only the live child’s `queued`
  occurrences and never calls the child prompt API. If that no-payload sweep
  cannot settle, the original child draft (including whitespace-only input) is
  restored to the current editor or the stale child slot. Child queue occurrence
  reads and mutations require the exact interactive continuable viewer Agent,
  its live registry identity, and its pinned direct parent (a Client-side
  currentness fact); ordinary child prompts send only the child identity to the
  rc.2 Host, which owns target authorization. The queue pane reads that
  same active child subject while the viewer is mounted; an unavailable child
  clears the pane rather than falling back to the parent's queue.

Known-unwritten outcomes are never reported as committed. An indeterminate
future wire result is not retried automatically or restored as if the queued
occurrence were known-unwritten. A no-payload whitespace draft may still be
restored without replaying the occurrence.

A single process-local submit FIFO covers ordinary prompts, explicit queue
prompts, Ctrl+S per-occurrence steer sweeps, and command execution including its
fallback prompt. Each gesture takes its turn before async preparation and
releases ordering and its business lifetime together after the semantic
command/write path settles.

Occurrence-level management of already accepted messages (recall-all, edit
and delete) remains a Host Inbox mutation under ordinary writer admission,
independent of the submit FIFO. Consumed occurrences are no longer pending.

A TUI-owned SESSIONLESS command (`/preset`, `/model`, `/settings`, ...) is
routed by `liveAgent()`: with a live Agent it executes through the Session's
command service, without one it executes locally and creates no Session. While
an accepted navigation is unsettled, `liveAgent() === undefined` is a
TRANSIENT fact, so the route is deferred until `SessionTransitionGate.whenSettled()`
resolves and then decided against the settled surface. Running the line locally
in that window would execute it against a surface the navigation is replacing,
and a pure read such as `/preset status` has no command card to render its
text — the user's command would silently disappear. A failed create still
settles to a genuinely sessionless surface, so the local route remains the
fallback.

The observation window starts at the navigation's FIRST synchronous step, not
at the gate: `/new` awaits its Workspace pre-selection before it may enter the
FIFO (a refused Workspace must not stop the old owner). The submission
controller therefore registers a navigation INTENT
(`SessionTransitionGate.beginIntent`) around the executing navigation command
and releases it at that command's terminal settlement. An intent is not a FIFO
slot and never touches the barrier: queued transitions still run, the old owner
stays untouched until the gate's own admission, and only `pending`/
`whenSettled` widen to cover the pre-gate phase. The post-create publication
gap (the Host Session exists before the Client owner is published) is covered
by the transition task's own gate occupancy.

A queue pull-back that settles while the intent is pending defers its local
draft restore to the pending navigation. The intent's terminal settlement may
abort those recalls ONLY when it is the last pending pre-gate owner
(`canSettleIntentRecalls`: one live intent and no executing/queued transition
task); an executing/queued transition or a second intent still owns the list
and its own commit/finally settles it. Non-navigation commands never settle
the list, so a refused pre-selection restores the recall while a gated
navigation keeps deciding it.

`SESSION_NAVIGATION_COMMANDS` (`/new`, the session browser and `/fork`/
`/rewind`) is deliberately exempt: those commands ARE the navigation
authority, their sessionless effect is visible without a command card, and a
deferred `/new` would replace the documented single-flight refusal with a
second Session after the first settled.

### Model / preset / create-open ordering

- A live Session model selection is a Session WRITE: `/model` dispatches
  `ModelCatalog.selectSessionModel` INSIDE the writer barrier
  (`SessionRuntime.withWriter(scope, …)`), so a transition that started first
  refuses the write before dispatch and a transition that starts after waits for
  it. The picker
  itself enters an in-place `Selecting…` state (a duplicate apply is never a
  second commit) and the footer shows the in-flight choice as `(selecting…)`
  while keeping the authoritative current value. The
  outcome drives presentation: `committed` follows the authoritative Session
  projection, `rejected`/`cancelled` returns to the model list with the Host
  refusal, and `indeterminate` dismisses without retry and never claims the
  requested model. `/model` and `/preset` capture their semantic SUBJECT once —
  the Session generation PLUS the exact session identity (including `undefined`
  for a sessionless surface) — and re-fence it after EVERY await and before any
  UI mutation; a same-generation Session-identity drift is `superseded` exactly
  like a generation bump, so the COMMAND drops the result (no repaint, no
  notice, no marker/presentation decision against any OTHER surface). The
  presenter retires ONLY its own stale panel through the slot-identity closer;
  a successor is never touched. A dropped live Session write also makes no
  default-intent claim:
  the sessionless global-default tracker is never entered by a live Session
  write, so nothing leaks into a later fresh create.
- Preset selection stays inside the local transition gate as coordination
  only: the Host owns the serialized switch, the blank re-check, the recompose
  transaction and the durable commit. The command captures the subject once
  (the typed `/preset <id>` path binds the subject it started with, never
  whatever Session exists when an await returns) and revalidates it after every
  await — roster, resolve, the Host transition (before classifying the result)
  and the follow-up catalog refresh (a superseded refresh never repaints).
  Blankness for the picker comes from the official turn-boundary projection,
  never the TUI transcript. `agent-preset/locked` is the
  race-proof final authority and maps to the started-session wording; the TUI
  never mutates its display to a rejected choice.
- A sessionless `/model` choice is a global-default intent. The footer derives
  its sessionless marker from that single tracker: `(selecting…)` while the
  default write is in flight, an explicit `(unconfirmed)` once it settles
  `indeterminate`, and NOTHING once an authoritative Host read MATCHES it
  (a matching read confirms the committed choice; a NONMATCHING read is
  confirm-only and leaves the unresolved intent in place — it never proves the
  write did not land); a reconciliation that restores an older still-pending intent
  shows `(selecting…)` again. EVERY in-flight
  write (and its fenced correction) is tracked and a fresh create AWAITS their
  settle before dispatching, so Host-default activation
  cannot race an older value; the wait is abort-aware, so a hung Host save can
  never block first creation past shutdown. The fresh create consumes the
  SETTLED persisted Host default and
  never durable-seeds a Session choice: a committed save is observed
  dynamically, and a FAILED latest intent is walked back in the UI
  — the create uses the actual Host default, it does NOT seed the failed
  selection (a fabricated choice would freeze a default the user never
  durably set, and the sticky failure would leak into later creates). The
  global default is BEST-EFFORT Host state: a fencing correction
  that itself fails is warned and leaves the persisted default stale until the
  next save — it never becomes durable Session authority.
- **Remote bounded pre-create wait.** The SAME barrier's Remote caller uses ONE
  10-second total budget per `awaitPendingDefaultWrite` call (never per write,
  never a Host RPC/HMR timeout). Expiry is a normal PRE-DISPATCH create refusal:
  no Session is created, no workspace chooser opens, no sticky unknown is
  recorded, and the raw write, barrier entry and default intent all stay owned
  for their own settlement. The lifetime/navigation abort keeps its own
  cancellation semantics and wins over a simultaneous expiry. The barrier's
  `pending` fact is the
  narrow read the sessionless apply admission uses; that admission itself is
  owned by [surface-behavior.md](./surface-behavior.md#model-picker-model).
- Fresh create has NO blind retry: one Host dispatch, and a post-publication
  create error is never reported as "the Session was never created" — the
  requested/published identity is preserved for later reconciliation. `/new`
  keeps the old surface
  until the create commits.
- Remote open is a Client selection, not Host activation:
  `ClientSessions.open()/binding()`. It fails closed for an unaddressable
  Session and never invents a Host resume RPC.

### Generation/stale fences

- The ownership core (`src/app/session/ownership-core.ts`) keeps the ONE
  **monotonic session generation**, bumped on EVERY session swap (switch,
  `/new`, `/fork`, rewind, open) by the bound runtime. Late async work from the
  old session captures the generation it started under and refuses to commit
  state once a newer generation owns the surface. Session IDENTITY is the opaque
  `SessionOwnerRef` + generation (`SessionSubject`), never a session id alone;
  identity and currentness come from the ownership core, not an Agent object.
- The submission re-validation checks the live owner SUBJECT (owner ref +
  generation) before mutating visible state.
- Rewind captures the source identity, generation and navigation epoch when the
  picker opens. Selection revalidates that full identity before dispatching the
  Host fork, so returning to the same Session id after newer navigation still
  rejects the stale picker row without creating a child.

## Session-owner retirement

The session layer drives retirement through `SessionOwnerRetirement`
(`src/app/session/owner-access.ts`). The Remote implementation in
`src/app/remote/session-owners.ts` releases the exact retained Client reference;
it does not retire the Host Agent, cancel the Turn, flush persistence or park
an in-process owner. Explicit Stop is a separate `cancel` operation, with
`whenIdleOrAbort` observing the captured owner; an unobservable generation is
not proof of idle. The bound runtime owns the timing and retirement report.
Shutdown waits for pending forks, then memoizes current-reference retirement
through the transition gate and writer barrier.

Interactive exit disposes the Client surface, reports the resume hint and
requests `appExit`; the Client root then retires its references and transport.
Same-process revision and HMR use the same Client-local ownership rules.
- **What a Client detach releases — navigation, surface revision, process
  exit and connection loss are DIFFERENT scopes**: none of them cancels a Host
  Turn. Explicit Stop remains separate.
  - Leaving the Session through `/new`, a selected `/sessions` switch or
    `/resume <id>` releases ONLY the replaced Session view: the Client releases
    the exact retained `tuiMainView` `SessionReference` of the Session it
    leaves, and the ownership core publishes the replacement. The Client root,
    its shared Connection/transport and the ONE physical surface stay alive, so
    the same Client keeps sending and receiving on the same transport after the
    switch (the M5-N navigation contract above).
  - A same-process Client SURFACE REVISION retires the old surface and its
    Session reference, then mounts the new revision on the SAME Client root,
    Context and transport (see "Same-process Client surface revision").
  - A CLIENT PROCESS EXIT is the only Client-side operation that enters the
    Client root/transport close: the exit controller disposes the Client
    surface and requests `appExit`, and the Client root's own disposal then
    retires its Session references and transport wrappers.
  - CONNECTION LOSS is a transport fact, not a Session operation: the
    Connection generation invalidates, observations bound to the old generation
    become unobservable (never proof of Host idle), and recovery follows the
    official reconnect/generation contract owned by
    `docs/architecture/host-client.md`. It is neither a Session navigation nor
    a Host cancel.

  Across ALL of these, a Host-owned pending Question/Approval forward must stay
  pending in the Host Gateway, and a later Client must answer the same
  event/call identity at most once. A split Client composition must install its
  interaction owner before the official Gateway event pump can consume the
  pending forwarded event; a surface teardown must not settle that Host event,
  and a permanent pending promise or private pending store is not a substitute
  for the official Loader readiness ordering.
- **Same-process Client surface revision**: when the internal split Client
  replaces its surface, ONE serial revision task slot owns the transition:
  close the old revision's input/admission, await the old runner's physical
  tty release and Session-reference retirement, dispose its UI and memoized
  application adapters in reverse, mount the new revision on the same Client
  Context/transport, and await its real `surfaceReady`. The root Domain plane,
  root interaction delivery owner and B1 transport stay alive across the
  revision; the same Host Question/Approval invocation is handed to the new
  surface at most once. A stop request aborts the in-flight revision and waits
  for that slot before releasing the Client root; a failed revision disposes
  its partial graph and exits the Client. The Host identity and Host business
  objects never change.

The process-local transition gate / operation barrier coordinate only the
TUI's Client writers; they do not take over Host ownership. The retirement
serializes against an in-flight transition through the same gate + barrier
(a FIFO no-op task waits for a running transition to settle — the lifecycle
abort already cancelled its create/open), then retires the CURRENT owner.

### Runner lifecycle contract: surface → retirement → transport

Every runner teardown path shares ONE frozen top-level order:

```text
normal unload / HMR:
  surface total cleanup attempt
  → Session retirement settlement
  → selected transport disposal

mounted fatal:
  same surface cleanup authority
  → bounded Session retirement
  → transport only if retirement settled
  → exit(1)
```

Surface cleanup is **non-truncating**: every independent surface-owned
resource is attempted in its original order even when a sibling throws
(`src/runtime/process/disposal.ts::runSyncDisposalSteps` runs every step, then rethrows the
single failure by identity or an `AggregateError`). Each surface owner applies this same non-truncating disposal rule. A cleanup
error is recorded (or surfaced) but never reorders or replaces the Session
retirement / selected-transport disposal: the surface failure is secondary,
the retirement outcome stays the returned HMR result.

`TuiApp.dispose()` remains **fail-closed** on the process live-TUI slot: the
non-truncating batch runs to the end, but the process slot is released only
when the WHOLE batch returned successfully — a final-dispose error keeps the
slot claimed (a half-torn-down surface is never publicly replaceable).

The mounted-fatal catch (`handleStartupFailure`) reaches the SAME
`disposeSurface` authority through a runner-scope ref, so a fatal after the
TUI mount runs the identical surface cleanup before the bounded retirement;
only a fatal before the surface owner exists keeps its own minimal
focus/abort safety. Cleanup errors never replace the original fatal message
and never prevent `exit(1)`.

## The submit path is guard-free (the decision)

A per-submit cross-process consistency check (stat + a full committed read
comparing the file against memory) USED to run before every Enter/Ctrl+S
send. It was removed: its cost grew with the session history
(`readFrom(id, 0)` parses the whole artifact), long submissions sat for
seconds on a silent no-feedback UI, and its one-time force-through token
invited exactly the double-write it existed to prevent. With the old guard
gone, the single-writer boundary is the DSH `SessionWriteLease`, and the
submit hot path performs ZERO persistence work (a runner-level test pins
this: `test/app/submit-hot-path.vitest.ts`). The web surface and other
pre-baseline TUIs are out of scope by design — they are not part of this
project's ownership model.

## Counting events in a session file (trap)

File rows are the **storage format**, not events. Packed `*-chunks` rows
(`seq0` + `dt`) expand via `decodeStorageRecord` into individual events with
real `seq` values. Any code that counts "events in the file" must expand
rows through the persistence read path (`readFrom`), which expands them;
naive line-counting does not.

## One live TUI per process

The vendored keybindings are a process-global singleton. `TuiApp.start()`
claims the process slot on the first successful start; `stop()` never releases
it; `dispose()` releases it LAST and only after a fully successful
non-truncating teardown. A second concurrently live `TuiApp` rejects
deterministically, and exclusivity is fail-closed: a failed final teardown keeps
the slot claimed, because a half-torn-down surface is never publicly
replaceable. External-editor suspend/resume, stop/start and screen swaps keep
the claim; a constructed app never touches the global keybindings.

Authority: `src/tui/process-slot.ts` (`claimProcessTuiSlot`,
`releaseProcessTuiSlot`) + `TuiApp.start/stop/dispose`.
Proof: `test/tui/process-tui-slot.vitest.ts`.
