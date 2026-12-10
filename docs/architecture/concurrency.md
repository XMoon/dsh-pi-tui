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
retirement through consumer-owned ports. The runner retains surface providers
and Direct composition; backend adapters own their own retirement semantics.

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
  The Direct adapter also retains the active prefix per exact live Agent for a
  late subagent-viewer attach, clears it at end/restart/disposal, and never
  writes that transient baseline to the durable Session. A continuable child
  viewer follows the current registered Agent lifecycle, so a same-session
  cold-resume after disposal rebinds to the new Agent at `turn/start` (before
  the first assistant frame) while delayed frames from the retired Agent remain
  fenced.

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
  is not rolled back because the persisted child is authoritative. The stale
  child owner is parked in a Direct-only pool and a later `/sessions` open
  claims it instead of starting a second writer;
- a rewind adoption's identity check could pass, then yield across the
  old-owner retirement await, letting a concurrent switch land and later be
  overwritten by the first continuation. The adoption critical section now
  rechecks the navigation identity under the gate.

### SessionTransitionGate — one transition at a time

`src/app/session/transition-gate.ts` is a **process-local single-writer queue**: ordinary
session transitions run inside `SessionTransitionGate.run`, held from BEFORE
the child create or Direct `resume` until the transaction settles. Host fork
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

1. QUIESCE OLD — a `stop-and-quiesce` backend runs `old.whenIdle()` then the
   FINAL flush; a `detach-client` backend runs neither (the Host Turn it is
   leaving keeps running, its `flush` is a Client no-op, and the admitted
   writers already drained in the barrier). May fail → abort, ZERO child side
   effects. For a USER NAVIGATION (`/new`, a selected-session switch) the
   session runtime has ALREADY applied the backend's navigation ownership at
   the transition admission, BEFORE the admitted writers drained (see
   "Navigation ownership"): a `stop-and-quiesce` backend sent ONE exact-owner
   stop and this quiesce waits for that stopped Turn to actually end, a
   `detach-client` backend sent no stop and has nothing to wait for. `/preset`
   and the other ordinary transitions never stop the owner they are replacing.
2. ALL TUI-owned preflight (preset/composition/stale checks — BEFORE the
   DSH boundary, so failures abort with ZERO side effects).
3. create/open the CHILD — may fail → abort; once it SUCCEEDS the child
   is published (`session/created` → persistence may already write its
   seed) and there is NO failure path after this point that may be
   interpreted as "the child never happened": `dispose()` stops an agent
   but never deletes a persisted session, and dsh has no durable rollback
   API. A rejection is NEVER retried (no same-ID recovery): the old
   session stays current and the user may retry.
4. COMMIT — a synchronous critical section: the generation reset runs BEFORE
   the new owner is published into the ownership core
   (`runOrdinaryCommit`, `src/app/session/commit-order.ts`), with no awaits
   between its steps.
5. RETIRE — retire the OLD owner through the retirement port: a
   `stop-and-quiesce` backend runs its official session-close order (see the
   session-owner retirement section) and waits for the committed child's
   abort-aware idle; a `detach-client` backend only releases the replaced
   Client reference, and its committed child is NOT waited to idle before the
   surface init/catalog (the target may legitimately be running). Child
   surface/catalog work is best-effort and the committed child always stands.
   When the transition runs INSIDE a DSH command execution (the official
   command executor dispatches `/new`), the `stop-and-quiesce` retirement is
   ARRANGED here but the captured OLD owner's physical retirement is deferred
   to that command's settlement: the executor appends `command/done` to the
   OLD Session only after the handler returns, so detaching it in the handler
   would lose the append. The committed child's checkpoint, quiesce and
   surface/catalog work keep their positions (see "Command-backed transition
   settlement").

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
Direct keeps its deferred `commitFirstSession` path unchanged.

### Fork dispatch and adoption

`/fork` and `/rewind` are deliberately not ordinary transition transactions.
They capture the source identity and navigation epoch, dispatch the semantic
Host fork immediately without `whenIdle()` or the destructive transition gate,
and keep the operation in the session runtime's pending-fork ledger through
adoption or parking. The Host boundary fixes the completed-turn cut at
admission, so a busy source is not waited to a later boundary.

When a known child settles, the runner rechecks the captured identity. A newer
navigation leaves the visible surface unchanged and parks the successful Direct
owner; it does not roll back the published child. If the identity is current,
a short gated handoff swaps the visible handle, bumps the generation, restores
rewind draft state, and retires the old owner. The adoption's post-commit child
phase follows the SAME `navigationKind` the ordinary transition consumes: a
`stop-and-quiesce` backend keeps the abort-aware child idle wait (it owns the
in-process Agent), while a `detach-client` backend initializes the committed
child's live surface and catalog immediately and never waits for the child's
Host idle — the Host fork business interface owns the cut and the child's
activity, and the adopted child may legitimately be running when this Client
arrives. Cleanup waits for pending forks
before retiring current and parked Direct owners, including late published-
with-error settlements.

A rejected `create`/`open` is handled WITHOUT any publication-phase
inference: the old session simply stays current and the user may retry.

`whenIdle()` is an INSTANT check, not a freeze: the old agent can be
woken again by a prompt in `queue` or `steer` mode while the transition still
awaits (flush, prepare, create). A write in that window would target a session
the transition is about to retire. Two mechanisms cover it, on DIFFERENT sides
of admission:

- A writer that starts BEFORE the transition has `whenIdle()` observe the
  active turn, but the transition cannot wait for it via `whenIdle()`. The
  `SessionOperationBarrier` is what makes the transition WAIT: every TUI-owned
  session write runs inside `runWriter` and every transition inside
  `runTransition`, so once a writer is ADMITTED the transition drains it before
  quiescing the old agent. An admitted writer therefore never re-reads the
  transition gate — doing so would truncate it mid-sweep (the writer-first
  contract).
- A writer that STARTS while a transition already holds the barrier is refused
  by the barrier itself (`TransitionInProgressError`), restores/keeps the
  draft, the invocation line or the shell card, and notifies "a session
  transition is in progress". This is the only gate-based refusal for a
  semantic write; there is no automatic retry.
- The submission re-validation (agent object + session generation) covers the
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

The `busy` flag alone cannot stop a writer that started BEFORE the
transition and is still awaiting a provider/IO — the
`SessionOperationBarrier` therefore runs every TUI-owned session write
inside `runWriter` and every transition inside `runTransition`: a
transition waits for in-flight writers to drain before it quiesces the old
agent, and writers that start while a transition holds the barrier are
refused (`TransitionInProgressError`).

`runTransition` also owns the ONE user-navigation admission seam
(`stopOldOwner`, see below). It runs after the freeze and before the drain,
exactly once; it is not a writer admission and ordinary writers stay refused
while it runs. The seam always performs the intent's scope/currentness check;
the Host stop itself belongs to a `stop-and-quiesce` backend (see "Navigation
ownership"), so a `detach-client` navigation still freezes and drains but
addresses no Host owner.

### Navigation ownership — leaving a Session

A user who leaves the current Session (`/new`, a Session-Browser selection,
`/resume <id>`) must not be blocked by the Turn they are leaving, and the two
backends own that Turn differently. The runtime consumes ONE capability,
`SessionOwnerRetirement.navigationKind`, assigned once by each adapter; the
commands, the picker and the renderer never branch on the backend:

- `stop-and-quiesce` (Direct) — the TUI and the Host share one process and the
  adapter owns the Agent, so a navigation sends ONE exact-owner stop of the
  captured old generation (`cancelForNavigation`: the same interrupt semantic
  as the control Stop, `keepInbox` included), then waits for that exact owner
  to settle and runs the final flush before the child is created.
- `detach-client` (Remote) — the Host owns the Agent and a retained Client
  reference's release never stops it, so a navigation only detaches the Client
  view: no Host cancel is dispatched and no idle is awaited, the exact Client
  reference is released after the synchronous commit, and the Host Turn keeps
  running (and keeps persisting) while the user reads another Session.

The canonical order is:

```text
UI intent captures the OLD generation (scope)
→ freeze new ordinary writers (barrier)
→ backend navigation ownership
    stop-and-quiesce: ONE exact-owner stop of the CAPTURED owner
    detach-client:    no Host stop (nothing is addressed)
→ admitted ordinary writers drain
→ stop-and-quiesce only: whenIdleOrAbort of the captured owner + final flush
→ create/open the target ONCE
→ synchronous owner publication
→ retire the replaced owner
    stop-and-quiesce: its own close-order cancel → idle → drain → flush → dispose
    detach-client:    release the replaced Client reference
→ committed child's post-commit phase
    stop-and-quiesce: abort-aware child idle wait, then surface init/catalog
    detach-client:    surface init/catalog immediately (the target may be running)
```

- The old owner is the semantic USER-NAVIGATION stop for a `stop-and-quiesce`
  backend only. It is NOT the shutdown `preCancel`, NOT the retirement
  close-order cancel (which still runs after the commit) and NOT a writer
  bypass.
- The identity is captured SYNCHRONOUSLY by the command owner before its first
  await (`/new`) or by the scoped browser intent. A stale capture — another
  navigation published first — aborts silently without touching the
  replacement generation, on BOTH backends. An UNSCOPED picker selection
  captures the owner it is actually leaving inside the gate, right before the
  freeze, so a queued later selection keeps its own FIFO intent instead of
  inheriting an older generation.
- The stop settlement taxonomy belongs to the `stop-and-quiesce` backend.
  ONLY a `committed` cancellation is permission to enter the next phase.
  `rejected` (a proven refusal), `cancelled` (confirmed pre-dispatch: the exact
  generation could not be addressed, or the runner is exiting) and
  `indeterminate` (the call WAS dispatched but its effect is unproven) all abort
  BEFORE the drain and before any child work: the current Session stays live,
  nothing is created/opened and nothing is retried. `cancelled` means "the
  cancel was NOT ADDRESSED", never "there is no work to stop": a disconnected
  Connection generation, a replaced binding or a released owner reference
  leaves the old Host Turn unproven, and `whenIdleOrAbort` returning
  `'unobservable'` for a rolled/released binding or a changed Connection
  generation is not proof of idle — the accepted stop carries its EXACT
  generation receipt into the quiesce, so a reconnect during the writer drain
  can never make the quiesce observe a later generation — navigation never
  reaches that quiesce without a `committed` stop. Only `indeterminate` states
  that the old Turn may already have stopped. The phase distinction comes from
  `SessionOwnerRetirement.cancelForNavigation`, which leaves the control
  `cancel` taxonomy untouched: the control Stop still reports a dispatched
  caller/carrier cancellation as `cancelled`, while navigation resolves that
  same reply as dispatched-unproven.
- A `detach-client` navigation never claims a Host Turn stopped: the intent's
  `admission.oldStopAccepted` stays false, so no "old turn stopped" wording is
  produced. Its failures state whether the target create/open was dispatched,
  published and committed — never a fabricated stop result and never a
  rollback of a published Host Session.
- Cancellation is never rolled back. On a `stop-and-quiesce` backend an
  ACCEPTED stop has two distinct proven facts: until the pre-commit
  OLD-owner quiesce completes, a failure says the stop was REQUESTED but its
  completion is not confirmed; only after an OBSERVED settle
  (`whenIdleOrAbort === false`) followed by the final flush does a failure say
  the old Turn is stopped and cannot be resumed. An `'unobservable'` quiesce
  (a rolled/released exact binding) is NOT a completed quiesce, and the Remote
  no-op flush adds no proof. A failure before any accepted stop owns no
  message.
- Browsing is read-only: opening `/sessions`, bare `/resume` or `/search` never
  stops the current owner. Only an explicit target selection enters this
  admission, and a selection that resolves to the CURRENT Session is a no-op
  that stops nothing on either backend.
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
- the backend cancel is the ONE-SHOT user interrupt of that exact owner
  (`SessionOwnerRetirement.cancel`), never the shutdown `preCancel`: Direct
  calls the captured `Agent.cancel(..., { keepInbox: true })`, Remote calls the
  exact borrowed `SessionFace.cancel()`; both return the shared `WriteOutcome`
  (`committed` / `rejected` / `indeterminate` / `cancelled`) and never retry an
  indeterminate result. Remote captures the official Connection generation
  before dispatch and re-checks it together with the exact binding after the
  reply; a reply from a superseded owner or connection generation is
  `indeterminate` (the call did dispatch, so it is never a definite
  success/refusal for the current generation);
- Task-Center subagent Stop uses the same admission, while the durable
  parent/child authority and the live activity/view fences still decide which
  child may be stopped. A legitimate Stop is therefore not refused merely
  because a navigation transition froze the ordinary writers.

The transition's commit ordering is unchanged: an admitted ordinary writer
still drains before the transition quiesces, flushes and commits, and the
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

The current Direct writes are asynchronous at the semantic boundary without
changing the ownership or ordering rules:

- Ordinary input uses `SessionWriter.prompt(sessionId, message, mode)`;
  `queue` and `steer` are explicit. Direct Agent admission exceptions settle as
  the official `session/agent-busy` rejection (`prompt rejected` plus the
  exception reason); only a successful Direct call settles as `committed`.
- Ctrl+S remains one operation-barrier turn. A payload-bearing draft takes
  priority and is sent alone through `prompt(..., 'steer')`; it never sweeps
  the queue. With an empty draft, it reads the `PendingInputReader` snapshot,
  selects only `placement: 'queued'`, revalidates the agent identity and
  generation, then calls `updateQueue({ kind: 'steer' })` once per occurrence in
  FIFO order. An empty-draft gesture is gated on `PendingInputSnapshot.running`;
  an idle subject is left untouched. Queue races settle per occurrence rather
  than aborting the whole sweep; missing/unavailable occurrences stop it quietly
  without replay, and a genuine or indeterminate failure never claims
  atomicity or retries. Direct validates edit content before Agent lookup;
  successful removals retire user `rpcId` upload bindings. A failure after
  removal, including retirement failure, is `indeterminate`; cancellation
  before confirmed removal remains `cancelled`.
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
  hides Direct cancellation knobs such as the user reason and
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
restored as editor input; that does not restore or replay the occurrence. Direct
normally returns confirmed `committed` or explicit
refusal outcomes; its exceptional non-occurrence failures continue through the
owned rejection path, while occurrence-level exceptions remain indeterminate
because removal may already have happened.

A single process-local submit FIFO covers ordinary prompts, explicit queue
prompts, Ctrl+S per-occurrence steer sweeps, and command execution including its
fallback prompt. Each gesture takes its turn before async preparation and, for
almost every gesture, releases ordering and its business lifetime together only
after the semantic command/write path settles, so delayed mention or attachment
preparation cannot let a later gesture overtake an earlier one.

The ONE exception separates those two releases. When a Direct Host `/compact`
resolves — against the official command service — to the official
argument-free manual-compaction definition, and that invocation's synchronously
appended `compaction/start` cites its own `command/run`, the turn releases its
ORDERING slot as the maintenance transaction begins. It keeps its complete
business lifetime: the command Promise, the command-settlement window, the Host
writer section, draft consumption and Session retirement still settle exactly
as before. Only an ordinary queued prompt — no slash line at all, therefore no
Host/TUI/skill command and no navigation — may use the open window: it reaches
the Host Inbox and is accepted there during the maintenance, and its model turn
starts only after the maintenance ends. The first later gesture that does not
qualify waits for the official command to settle while holding its own FIFO
position, so a queued prompt behind it cannot overtake. A same-named plugin or
Session-scoped override, an argued `/compact ...` line, every other Host command
and the Remote backend never open the window; Remote keeps the fully serial
ordering. The ordering window is a transient same-process fact owned by the
proving turn — never a cached "Host is compacting" state, and never a release of
the writer barrier, the accepted-write lifetime or a command outcome.

The exception decides only which NEW submissions may reach the Host during a
maintenance. Occurrence-level management of a message the Host has already
accepted — recall-all (Alt+↑), edit and delete through the Queue Manager — stays
a direct Host Inbox mutation under the ordinary writer admission: it is never
re-ordered by the submit FIFO, never blocked by the exception's window, and it
keeps the existing occurrence identity and settlement classification. An
occurrence the Agent has already consumed is no longer pending and cannot be
managed as if it were.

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
gap (the Host Session exists before the Direct owner is published) is covered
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
  settle before dispatching, so the Direct adapter's Host-default activation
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
  cancellation semantics and wins over a simultaneous expiry. Direct keeps its
  existing abort-aware, unbounded wait-all. The barrier's `pending` fact is the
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
  the Direct Agent object is reachable only through the Direct owner registry,
  and the transitional `currentDirectAttachment()` projection serves Direct
  DATA/OPERATION reads only — identity and currentness always come from the
  core.
- The submission re-validation checks the live owner SUBJECT (owner ref +
  generation) before mutating visible state.
- Rewind captures the source identity, generation and navigation epoch when the
  picker opens. Selection revalidates that full identity before dispatching the
  Host fork, so returning to the same Session id after newer navigation still
  rejects the stale picker row without creating a child.

## Session-owner retirement

The session layer drives retirement through the consumer-owned
`SessionOwnerRetirement` port (`src/app/session/owner-access.ts`): quiesce or
pre-cancel one owner, retire it in the official session-close order, park a
refused fork's owner for a later claim, and report the retirement outcome: when
a `durabilityFailure` exists the surface shows the SEMANTIC "the latest events
may not be persisted" warning; otherwise, if any failures remain, it summarizes
them for the user with the BACKEND-defined phase labels (diagnostic labels only
— never a cross-backend contract). The bound runtime owns WHEN to retire and
the control flow after an abort.

The backend adapter that implements the port on the in-process path is
`src/app/direct/owner-retirement.ts`; it owns the exactly-once shutdown cancel,
the abort listener and the fixed-phase execution
(`src/runtime/direct/owned-session-retirement.ts`). On the Direct backend the
TUI and the Host share one process and the TUI created the top-level Agent, so
the adapter's cancel/dispose really does release Agent-scoped work. That is
NOT a future Remote `session.close` RPC — a Remote client closes its client-side
observation/connection state through official DSH client contracts and never
destroys the Host Agent, which is exactly why the port fixes only the
observable contract (await quiescence and report which condition ended the
wait) and leaves HOW an abort is reflected onto the owner to the backend.

That ownership difference is declared explicitly, not inferred from a missing
cancel receipt: `navigationKind` is `'stop-and-quiesce'` on the Direct adapter
(it owns the Agent lifecycle in-process) and `'detach-client'` on the Remote
adapter (`src/app/remote/session-owners.ts`, where `retire` releases the exact
retained Client reference and `flush`/`preCancel` are deliberate no-ops). The
runtime consumes that ONE field for user navigation, so no command, picker or
renderer decides the policy itself (see "Navigation ownership"). A Remote
`whenIdleOrAbort` still observes the official `SessionSnapshot.running` under
its exact binding/Connection-generation fence; it is simply not part of the
ordinary navigation path, because the Host Turn is allowed to keep running.

The retirement order is mode-dependent, because the two modes have different
durability owners:

```text
transition (the Host stays live):  cancel → idle → descendants → sessions.flush → dispose
shutdown / HMR / parked exit:       cancel → idle → descendants → AgentHandle.dispose
```

- `cancel` — `agent.cancel({ kind: 'user' })` stops new main-Agent work.
- `idle` — `agent.whenIdle()` awaits the main Agent's quiescence.
- `descendants` — `subagents.drainContinuableDescendants([agent])` closes
  continuable admission below the exact parent, stops visible descendant
  Activations, and releases their `AgentHandle`s child-first. This is the
  piece that previously let a continuable subagent keep the process alive
  for minutes after the TUI exited.
- `flush` (transition only) — the FINAL `sessions.flush` runs AFTER the
  descendant drain, so the durability boundary includes every descendant
  settlement. It is ISSUED while the live-Host regime holds, which is what
  makes it the transition's own durability barrier; it is not immune to a
  concurrent close that STARTS during the flush (see the overtake rule
  below), and a failure it records is never reclassified.
- `dispose` — `AgentHandle.dispose()` releases the persistence writer and
  stops Agent-scoped background jobs (the TUI never enumerates/kills jobs
  itself — DSH jobs lifecycle is bound to the Agent scope). In shutdown
  mode this disposal IS the durability settlement (no flush phase runs to
  compete with it): it joins DSH's own durable handle close/drain.

The shutdown mode deliberately runs NO explicit `sessions.flush`: during
root unload the DSH agent loop and the JSONL backend may already be closing
the same write handle (the backend's `session/disposed` listener and its
open-handle close sweep), and a flush issued after `closing` started is
rejected with `flush on a closed handle`. Re-issuing that flush would race
DSH's close authority instead of adding durability; a shutdown dispose
failure is therefore reported as durability UNCONFIRMED (never as a flush
failure, and never as proof that data was lost).

The transition mode is not a synonym for "the lifecycle is live"; it is a
claim that must still hold when the flush phase RUNS. A transition (or fork
adoption) retirement can enter while the lifecycle is live and then span its
own `idle`/`descendants` awaits across an exit — the shutdown does not wait
for an in-flight transition retirement, so the root teardown can start
closing that write handle mid-retirement. The retirement therefore re-reads
the authoritative lifecycle fact at flush time: once the lifecycle aborted,
the retirement does not START an explicit flush (the same fact the cancel
phase reads to choose the shutdown cancel). That decision is only about
starting the phase; it never decides how a failure of an
already-started flush is classified (the rule below fixes durability to
that flush).

A successful ordinary transition also checkpoints the COMMITTED child:
IMMEDIATELY after the synchronous commit, BEFORE the OLD owner's retirement
(whose descendant drain is unbounded), before the abort-aware child quiesce
(which only a `stop-and-quiesce` backend has — a `detach-client` backend goes
straight to the surface work) and before any surface work, ONE
`retirement.flush(nextOwner)` materializes the new session's durable boundary
(an empty `/new` session has no events, so only an explicit flush makes it
resumable; on a `detach-client` backend that flush is the port's Client no-op
and makes no durable claim). That position is part of the
contract, not an implementation detail: a shutdown closes the handle
concurrently with the transaction, and DSH's close drains what was appended
but does NOT materialize a never-appended session — a checkpoint parked
behind the quiesce await can therefore be stranded by the very exit it must
survive. The checkpoint uses the commit-time owner only — never a re-read —
and a failure never rolls the child back or misreports the switch: the
surface warns "session committed, durability checkpoint failed" with the
original error. Both the diagnostic and that single notice are emitted AT
the failure itself, before the next unbounded await, because the OLD owner's
retirement and the child quiesce can outlive the process's shutdown budget; a
later summary re-logs the failure as part of the transaction but never
re-reports it as a second durability failure.

### Command-backed transition settlement

A user navigation can be dispatched by the official DSH command executor
(`/new` is registered with the Host command service). The executor appends
`command/run` to the Session of the Agent it was invoked with BEFORE the
handler runs, and appends `command/done` to that SAME Session after the
handler settles. The handler's transition replaces that Session, so a
`stop-and-quiesce` retirement performed inside the handler would detach the
Session before the executor's own `command/done` append, and that append
would fail with "cannot append outside a SessionStore" — a real durability
loss of the command lifecycle, not a cosmetic error.

The runtime therefore splits ONLY the physical retirement of a captured OLD
owner when ALL of the following hold: the backend's navigation kind is
`stop-and-quiesce` (Direct) and a command-settlement window is open (the
submission opened it before dispatching the command plane). The deferred
retirement joins the SAME process-local queue the `/fork` source retirement
uses, and the command's settlement drains it after the executor appended
`command/done`. Ordering:

```text
DSH command/run on A
→ transition(A → B): capture A, quiesce/freeze, create B, COMMIT B
   → B's durability checkpoint (first post-commit step, position unchanged)
   → register A's source-owner release pin, DEFER ONLY retire(A)
   → init B / catalog / report switch
→ handler returns
→ DSH command/done on A (accepted: A is still attached)
→ command settlement: retire(A) → B's FIFO/submit release follows
```

- The deferral covers the OLD owner only. The committed child's checkpoint
  stays the first post-commit step, and the child quiesce/surface/catalog
  work is not delayed.
- The source-owner release pin is the ONE owner-release ledger
  (`SessionOwnershipCore`): a reopen/resume of the replaced id waits for the
  EXACT release (the old write lease is not handed to a second owner). The
  pin is released when the deferred retirement finishes, success or contained
  failure — never left pending by a failed phase.
- The deferred retirement's own failures are diagnosed by the deferred
  callback with the OLD and NEW Session identities (the transaction summary
  already reported the committed child; a failed old-owner phase is never
  rewritten as success).
- An EXIT during this window waits for the pending command settlement and the
  queued retirement before it retires the current owner: the DSH handle is
  never closed before `command/done`.
- A NON-command transition (a Session Browser switch, the rewind picker's
  awaited source retirement, a first-session create) and every
  `detach-client` (Remote) navigation keep their baseline ordering: the
  replaced owner/reference is settled INSIDE the transaction, with no
  deferral and no pin.

A flush can also be OVERTAKEN while it is in flight: DSH re-checks the
handle's closing state inside the flush's own turn, so a `close()` that
starts after the flush was issued refuses it. Two rules bound what pi-tui
may conclude from that:

- An explicit flush is not ISSUED once the lifecycle has aborted (the exit
  owns durability then). This is a decision before the call, never a
  re-reading of its failure: refusing to START a shutdown flush and hiding a
  failure of one already started are different rules and never merge.
- Once a flush HAS been issued, a rejection is always recorded and
  reported. The lifecycle flag is not evidence about the cause:
  `sessions.flush` awaits every `session/flush` listener, so the failure can
  be a real persistence I/O error rather than a close takeover, and an
  aborted lifecycle does not distinguish them. A recorded flush failure
  therefore always owns durability for the report — a later successful
  close proves only the close's own drain, never that every listener
  succeeded. Only when no flush failure happened does the shutdown dispose
  decide (durability unconfirmed). The failing phase stays in the report and
  reaches the user (or the diagnostics when the surface is gone), including
  on the aborted post-commit early return. No error is reclassified by error
  text or by the lifecycle flag.

A never-materialized session is the exception the checkpoint placement above
exists for: the close cannot be its durability owner, which is why the
checkpoint is never suppressed. DSH `AgentHandle.dispose` remains the sole
final close/drain authority; the pi-tui flush only establishes the
recoverable boundary while the Host is live. Root shutdown never waits for
a full retirement before `appExit`.

Every phase is individually contained: a failure is recorded and the next
phase still runs, so one failure can never re-create a handle leak (a
skipped dispose would pin the old session lease).

Where it runs:

- **Interactive exit** (`/exit`, Ctrl+C/D, plain `exit`): the exit
  controller latches, disposes the Client surface, then runs ONE synchronous
  Direct-retirement preparation hook, then prints the resume hint and
  requests `appExit`:

  ```text
  latch
  → dispose/restore the Client surface
  → synchronously cancel the exact CURRENT Direct owner
  → resume hint
  → appExit
  → application-tree disposer joins the SAME memoized retirement:
       idle → descendants → dispose (shutdown mode: DSH close owns durability)
  ```

  Only the FIRST cancel comes forward. It is needed because the ordinary
  exit reaches the appExit disposal through `transitionGate.run(...)`, whose
  task is scheduled on a promise continuation: the root teardown could
  unregister the inbox projection before the retirement's async `cancel`
  phase ran (`phase=cancel ... its projection registration is not active`).
  The TUI still never awaits `whenIdle` / drain / flush / dispose in front of
  `appExit` — that full retirement stays inside the application-tree disposal
  under the DSH process-shutdown watchdog.

  The pre-cancel is deduplicated by **exact Agent object identity**, not by a
  boolean or a session id: a session transition that commits during the exit
  replaces the current owner, and the NEW owner must still be cancelled by the
  retirement's cancel phase. A pre-cancel that THROWS is not recorded as done,
  so the retirement retries it. This is Direct-only shutdown preparation; it
  is not the Remote `session.close`, and parked owners are retired by the
  disposal's own loop rather than by the interactive call stack.

  Every shutdown-aware cancel shares that one identity set, because more than
  one owner can be cancelled in a single exit: the current owner is
  pre-cancelled before `appExit`, and a session transition or fork that commits
  AFTERWARDS still retires the owner it replaced. Those transition/fork cancel
  phases join the same set while the lifecycle signal is aborted (outside
  shutdown they keep the ordinary cancel semantics), which is what keeps a late
  non-cooperative child create from producing a second cancel after the root
  teardown unregistered the inbox projection. The `whenIdleOrAbort`
  lifecycle-abort listener contains a throwing cancel and rejects its quiesce
  instead: an `AbortSignal` is a Node EventTarget, so a listener exception
  would otherwise become an `uncaughtException` that the caller's `try`/`catch`
  cannot observe, and the memoized retirement would never get to retry. The
  listener rejects the RAW thrown value — any formatting step (`String(value)`,
  an unprotected `instanceof`, a `.message` read) can itself throw for a
  hostile value, which would escape the listener the same way; observation
  downstream goes through the repo's total error formatters.
- **HMR / runner fiber unload**: the fiber disposer is async (Cordis
  unloads await it) and runs the SAME memoized retirement — one teardown
  promise shared by every teardown path, never four copies. That entry has no
  exit-controller hook, so `retireOwnedSession` performs the same synchronous
  pre-cancel itself before creating the memoized promise.
- **What a Client detach releases — navigation, surface revision, process
  exit and connection loss are DIFFERENT scopes**: none of them invokes the
  Direct/runtime Session retirement cancel; that cancel remains the explicit
  Stop authority (the Direct in-process navigation stop is the separate
  `stop-and-quiesce` ownership described above, never a Client detach).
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
    retires its Session references and transport wrappers (see "Interactive
    exit" above).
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
- **Successful ordinary session transition** (`/new`, `/sessions` switch,
  or open): a USER NAVIGATION applies the backend's navigation ownership at the
  transition admission (before the drain). A `stop-and-quiesce` backend (Direct)
  first sends its one exact-owner stop, then the pre-commit quiesce
  (whenIdle + flush) waits for that Turn to end, and AFTER the commit the old
  owner is retired with the same fixed order, so the old Agent's continuable
  descendants are drained and its final flush lands after the drain. A
  `detach-client` backend (Remote) sends no Host cancel and runs no old-owner
  quiesce: the admitted Client writers drain, the commit is synchronous, the
  replaced Client reference is released, and the Host Turn keeps running. A
  failed child create never drains or disposes the old owner — the old session
  stays current; on a `stop-and-quiesce` backend, when the navigation stop was
  accepted, the failure says the old Turn is already stopped (the transaction
  semantics are unchanged), while a `detach-client` failure never claims a Turn
  stop at all.
- **Fork/rewind adoption:** Host publication is not rolled back on navigation
  supersession. Current Direct adoption retires the old owner after the gated
  visible handoff; a successful unselected child remains parked for a later
  owner claim, and runner teardown retires all remaining parked owners.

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
