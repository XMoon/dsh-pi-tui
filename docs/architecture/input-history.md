# Input history: recall and search

## What this records

What the recall-order contract is, how the Client-root Session-scoped recall
works, and how the Host accepted-history search finds a submitted prompt.

## Legacy Direct input-history files (retired)

Earlier Direct versions wrote per-directory append-only JSONL files under
`$DSH_HOME/user-history/<md5(cwd)>.jsonl`. Direct is retired: the Daemon Client
constructs no file writer, reader or known-cwd set for them. The existing files
are retained byte-for-byte on disk and are never read, imported, displayed as
current history or deleted.

## Ctrl+R history search

`Ctrl+R` replaces the EDITOR SEAT with the input-history search surface
(host-reserved key; plugins can never claim it). It is "find and EDIT", never
"find and run": the Transcript keeps rendering above it and the ordinary footer
below it, and the panel is an editor-seat tenant — not an overlay and not a
second screen. The Scope, filtering, currentness, Enter, Esc, Ctrl+C and Copy
rules below are renderer-independent behavior contracts. The **layout,
pointer and visual rules in the remainder of this section are PiTui-specific
presentation**; the TSP renderer's native presentation has its own section
below.

- **Scopes**: `Tab` cycles the available scopes; the query survives the switch.
  - `Current session` — only the CURRENT session's accepted Host inputs,
    filtered by the captured Session identity. A Session can outlive the working
    directory it was submitted from, so its rows may span multiple event-time
    directories. A matching row's displayed directory is its own event-time
    directory, else `Directory: Unknown` — never the open-time cwd.
  - `Current directory` — accepted Host inputs whose event-time directory is
    the confirmed effective Host directory. It joins the tabs and cycle only
    while this open has a confirmed Host directory.
  - `All directories` — the Host-wide accepted history.
  - A live Session's initial scope is `Current session`; a matching, confirmed
    blank-session Directory preference may make the initial or adopted scope
    `Current directory` once under the [Remote accepted-history authority](#remote-accepted-history-search-daemon-host).
    Without a session identity the seat starts in `All directories` and offers
    no Session scope; a first confirmed Workspace Directory may adopt
    `Current directory` once under that same authority rule.
- **Filtering**: case-insensitive substring over the content; an empty
  query browses the most recent history.
- **Layout (one vertical presentation at every width)**: a top boundary `─`
  (Owner decision D15), then the `Input History` header with the scope tabs and
  the `F2` hint, the query row, a `Results · N shown` counter, a single-line
  results window (at most eight painted rows, following the selection), the
  Results/Preview divider, then the `Preview`, the action bar and a bottom
  boundary `─` (below the action bar, against the footer). The two boundary
  rules are preferred and may compress the Results/Preview regions, but they
  never cost the mandatory Header/Query/Action Bar, at least one result row or at
  least one Preview content row: when the budget cannot satisfy all of those the
  bottom rule is removed first, then the top one; a loading/empty/failed state
  keeps at least its one status/message row. A rule never takes a
  transcript/footer row.
  `F2` toggles the seat between its normal (≈63% of the terminal) and expanded
  (≈80%) target height; the real grant also reserves the live non-seat chrome
  and one transcript row, so a small terminal drops the Preview before it drops
  the visible selected result.
- **Preview**: the selected row's FULL soft-wrapped multi-line content with its
  OWN scroll position (`Alt+↑`/`Alt+↓` one row, `Alt+PgUp`/`Alt+PgDn` one page,
  `Alt+Home`/`Alt+End` first/last) and ONE trailing metadata row
  (`Scope: … · Directory: … · Time: … · Session: …`; a legacy row honestly shows
  `Time unknown`, never a fabricated time). The Preview never truncates the
  source with a marker. `↑`/`↓`/`PgUp`/`PgDn` keep selecting in the results list;
  the list shows the prompt only, with the directory prefix in
  `All directories` only.
- **Stable viewport**: the nominal seat grant and the
  Header/query/Results/divider/Preview/metadata/action boundaries are derived
  from the LIVE terminal geometry and expanded state ALONE — never from the
  result count, body presence, searching/loading/error state or index
  readiness. Every search state paints the same nominal slots: a status message
  occupies the first results slot, and the remaining Results/Preview/metadata
  slots stay as inert blank reserve. Blank reserve never acts as a selectable
  result and never offers Copy/Use; only a ready page with a painted selected
  row is actionable. A stale press cannot act on replacement/blank cells after a
  material page, query or body change.
- **Copy**: `Alt+C` copies the EXACT stored prompt (both roots); in Transcript
  Fullscreen the Preview heading also carries clickable `Copy All [Alt+C]` and
  `Use Selected [Enter]` (the verb is never bracketed; the whole item is hidden
  when it cannot fit, while `Alt+C`/Enter stay available).
- **Enter** puts the selected text back into the CURRENT editor (via
  `setEditorText`) and closes the seat — it never submits and never writes a
  hidden host editor behind a plugin winner. **Esc**/**Ctrl+C** close it with
  the draft, cursor, input mode and pending paste content untouched, and those
  two keys are consumed by the seat while it is active (closing History never
  interrupts the agent or quits the TUI).
- **Session currentness**: `Ctrl+R` captures the runtime's SINGLE
  `SessionScopeAuthority` scope once (exact owner + generation) and the seat's
  search/accept/copy/async guards re-read that same capture. A session switch, a
  same-id reopen (A→B→A), a same-owner generation bump or the sessionless→first
  session publication therefore makes the old seat logically dead the instant the
  new owner is published: the runner physically closes it in the same synchronous
  commit (before the new Session's first editable frame), a UI cleanup failure can
  never roll the published Session back, and Enter/Copy/async results from the old
  scope are refused rather than written into the new Session. A live blocking
  owner (Question / Approval / Save Location) PARKS the seat instead — the SAME
  instance with its query/selection/Preview anchor returns after the LAST blocker
  settles.
- **Pointer (Transcript Fullscreen only)**: clicking a result row SELECTS it
  (it does not accept); the explicit `Use Selected [Enter]` / `Copy All [Alt+C]`
  cells act,
  the wheel scrolls the list or the Preview under the pointer only, and a
  Preview drag copies the exact original source substring. Every COMPLETE
  painted Header scope label is also a direct target for that scope — the
  click selects the requested scope instead of simulating a Tab cycle; the
  active scope is a strict no-op, a sessionless seat has no Session label, the
  query survives, and the same last-painted frame, generation and captured
  tenant currentness fences govern the gesture. Header title/blank/F2 and any
  clipped label are inert, and the Header follows the same pointer-capability
  guard as the rest of the seat. The Footer `Scope [Tab]` action and the
  keyboard `Tab` keep their original cycle semantics. The regular main
  screen has NO application mouse: it is fully keyboard-driven and the
  terminal's native selection/scrollback is untouched.
- **Search source**: the Host accepted-history search seat
  (`src/runtime/history-search-seat.ts`) and `src/tui/panels/history-panel.ts`
  (the editor-seat surface). The exact
  original-text cell mapping the Preview drag shares with the Job Command page
  lives in `src/tui/components/source-text-layout.ts`.

### TSP native History presentation

The experimental Tern Surface Protocol renderer presents the SAME `Ctrl+R`
input-history behavior as one short-lived Dock card above the ONE Quiet
Composer, inside the existing inline surface. It is not a `mode:'screen'`, an
overlay, a second stdin reader, a second composer or a second History owner.
The Main transcript and the ordinary native footer keep rendering above and
below it, and the Composer stays visible (its business controls are disabled
while the card owns the seat).

- **One authority per fact.** The card consumes the SAME Host
  accepted-history seat, atomic `captureHistoryScope()` capture and Remote
  scope face the PiTui panel consumes; it never scans a file, re-derives a
  Session identity from a string, caches rows across sessions or owns a
  clipboard policy. Copy uses the existing Client-local copy callback with the
  exact stored bytes, and Restore uses the ONE controlled composer's
  whole-document write — never a submit, a steer, a History write or an
  attachment intake.
- **Scopes and currentness.** Scope behavior follows the shared Remote contract
  below: a live Session starts in `Session` (a matching confirmed blank-session
  Directory preference may open or adopt `Directory` once), while a sessionless
  start opens in `All` and never offers a Session Scope (a first confirmed
  Workspace Directory may be adopted once under the same authority rule). The
  single Scope control cycles the available scopes in `Session → Directory →
  All` order with the query preserved, including `Directory` only while this
  open has a confirmed Host directory. `Tab`/`Shift+Tab` and the keyboard/pointer
  routes converge on the same admission. Every acting entry — a key, a click, a
  read settlement, a copy settlement — re-checks the captured owner+generation,
  so a publication, a same-id reopen or a generation bump retires the older card.
- **Keys.** `Ctrl+R` opens one card or returns the caret to the SAME instance.
  `↑/↓`, `PgUp`/`PgDn` select within the settled first page and reveal the
  selected row; `Alt+↑/↓`, `Alt+PgUp/PgDn`, `Alt+Home/End` scroll the Preview
  independently. `Tab`/`Shift+Tab` cycle the Scope, `F2` expands or collapses
  the same card, `Enter` restores only, `Alt+C`/`Copy all` copies only, and
  `Esc`/`Ctrl+C`/`×` cancel only. While the card owns the seat every key is
  consumed by it: a closing `Ctrl+C` never interrupts the Agent. The next
  independent Enter follows the normal submission contract.
- **Pointer.** Result rows are native buttons whose click SELECTS; the explicit
  `Restore to draft` button is the one draft write. The Scope, Expand, Close,
  Copy and Retry controls are native buttons too. A click addressed at a
  retired frame is refused by the frame's real node identity; a card under a
  Question/Approval parks the SAME instance and returns after the last blocker,
  while a non-blocking Presenter closes it synchronously.
- **Presentation.** The card is ONE light-bordered Dock surface: Header + one
  neutral Scope button + Expand/Close, one official native search input, a
  scrollable results list and an independently scrollable full Preview, and the
  `Copy all` / `Restore to draft` action row. Wide panes put the list beside the
  Preview; narrow panes stack them; short panes compress decoration first and
  keep the query, at least one result row, both actions, the Composer and the
  Footer. The Preview keeps the original soft-wrapped text — never a `… more`
  pretence — and states `Time unknown` for a legacy row. `Results · N shown`
  counts the displayed first page, never a global total. Panes that did not
  negotiate the kinds and features this card really paints state that History
  search is unavailable instead of painting a reduced secondary UI.

### Remote accepted-history search (Daemon Host)

On the split-process Daemon backend, `Ctrl+R` consumes the Host-owned accepted
history projection. The Host contract is
[host-client.md](./host-client.md#host-accepted-input-history-search-host-owned);
this section owns the Client-visible behaviour shared by the PiTui panel and the
TSP native card.

- **One shared seat, two renderers.** The existing open/query/page/body owner
  is the only query authority; each renderer paints its committed view and
  keeps its existing row budget, keys and pointer routes. Neither renderer
  polls or reads the Host directly.
- **Corpus membership (root-only).** Only ordinary main Sessions contribute to
  search/readText/recall. A Session whose immutable official header says
  `origin === 'subagent'` admits ZERO occurrences even though its delegated
  initial task is still `source.kind === 'user'`; an ordinary fork contributes
  only its OWN post-inherited-cut input, never the inherited parent prefix. The
  exclusion is applied by the same admission fold that projects the occurrence,
  before the message body is parsed, and a verified child target answers the
  truthful ready-empty state (never another Session's rows).
  - **Cold legacy scope.** A cold persisted-only Session that the official Host
    roster positively classifies as `migration-required` with a JSONL location is
    temporarily absent from Host search/readText/recall while it has no live or
    accepted/repair obligation. This is a product scope omission, not source
    deletion: Session Browser, Resume/Fork and the durable log are unchanged.
    After official resume/write migration, or a later roster observation that
    reports `current`, the existing Host repair/full-pass path indexes it normally.
- **Statuses.** `loading` is the truthful first-cold-round warmup, `partial` is
  the same healthy round offering only already-verified IDs, and `ready` is
  the original complete result with the normal cursor/More. `incomplete`,
  `unavailable`, `denied`, `failed`, `stale` and `too-long` remain blocking;
  they never become an empty partial page. A partial page never carries a
  cursor and never offers More.
- **Progress.** A partial view states the verified count against the fixed
  expected roster (`Indexing settled/total (n%)`) in the existing Results/status
  row; the percentage is derived from safe integers, never a time estimate.
  The count may decrease when a source is revoked. `settled === total` remains
  visually partial until `ready`. A partial empty page says
  `No matches yet — indexing…`; the ready empty state keeps `No matches`.
- **Refresh.** After a committed `loading` or `partial` first page, the same
  live open schedules ONE first-page refresh 1000 ms later. It is the existing
  seat timer/cancellation lifecycle (no interval, no renderer/Host poll, no
  stacked request). Typing, a scope change, manual Retry or close cancels it;
  `ready`, denial, transport failure, real `incomplete`/`unavailable`/`stale`
  and scope retirement stop it. A refresh never enters the full-screen
  `searching` state, never clears a still-valid first page before its current
  answer, and never appends.
- **Selection and body.** A refresh replaces the first page atomically. The
  selected row survives only while its COMPLETE row identity (id, event seq,
  accepted time, cwd, length, hash, non-text flag, preview) still exists;
  otherwise the old exact body/actions are withdrawn and one new exact read
  starts for the new first row (or none). A progress-only update keeps the
  selection, the verified exact text, the list/Preview scroll anchors and the
  query caret, and re-reads nothing.
- **Actions.** Copy/Restore require the same hash-verified exact body as
  `ready`; an empty body is not actionable and a failed body keeps its reason
  with no automatic retry. A material page/reorder change retires older painted
  action identities, so a press or intent from the previous frame cannot act
  on the row that moved into its cells. The exact body remains the accepted
  snapshot already verified at read time; it adds no per-Copy Host RPC.
- **Errors.** A first-page `loading`/failure answer withdraws the previous
  rows, body, cursor and action eligibility instead of presenting stale
  partial data as current; a real fault stops automatic refresh and the
  ordinary Retry/reopen path remains the user's recovery.

### Recall-order contract (trap: get this backwards and ↑ shows the OLDEST entry)

Both editor adapters consume the **newest-first** projection of the Client-root
Session-scoped recall authority (`InputMemoryRecall`): the PiTui adapter mirrors
the snapshot into its editor stack in reverse (the editor's `addToHistory`
unshifts), and the TSP composer reads the snapshot directly at each arrow. The
first `↑` must recall the MOST RECENT submission — this is pinned by
`test/tui/input-experience.vitest.ts` ("seeded input history recalls entries
with the up arrow"), `test/client/pitui-composer-recall.vitest.ts` and the TSP
composer tests.

### The two editors' ↑/↓ presentation

Both editor adapters read the SAME newest-first projection of the Client-root
Session-scoped recall authority; their vertical-caret model is deliberately
different because the layout owner is different:

- PiTui owns its own visual soft-wrap map, so ↑/↓ first move across the lines
  it actually painted, then walk its editor history stack at the first/last
  VISUAL line.
- The Tern Surface Protocol's `ui.editor` owns the TSP renderer's layout, so
  the TSP composer moves by hard logical lines (`\n`; a complete CRLF pair is
  one cluster), keeps its desired column in grapheme clusters and consults the
  kernel only at the first/last LOGICAL line. It never guesses the client's
  soft-wrap width. Soft-wrapped visual-row arrow parity with PiTui is not part
  of this contract; the client's own editor remains the layout authority.

In both adapters, leaving index 0 downward restores the exact draft and caret
that browsing replaced; a real text edit ends the browse and makes the recalled
row ordinary editable content. Browsing never submits, writes a row, switches a
Session or paints a second input surface. A formal owner publication
(`beginInputHistoryScope`) retires the short-lived browse bookmark and binds the
root recall scope (a different Session/carrier clears the outgoing projection,
a same-scope remount keeps it). A current-owner asynchronous reseed — the Host
seed commit (`reseedInputRecall`) — restores the exact pre-browse draft/caret,
ends that browse and replaces the projection, while a settlement, a repaint or a
pre-publication hydration window leaves the current browse alone. A Host seed
released for a no-longer-current scope never mutates the visible list. Entering the
first recalled row consults the application's existing pasted-path delivery and
plain-history eligibility; a refusal keeps the draft, caret and live paste
leases, starts no browse, and discards the aborted attempt's pending bookmark so
the next successful entry records the draft position that actually entered (an
empty scope starts no browse and keeps no bookmark either). A whole-document
recall replacement retires old pasted-path leases, so a late image read cannot
rewrite bytes inside a history row.

### Seeding at boot (trap: deferred start has no session)

A deferred start has no Session at boot, so there is no Host Session seed yet.
The Client never seeds from a Client history file; its boot recall is empty
until the current Session's Host seed commits (see the next section).

### Daemon/Split Client: Session-scoped and blank-directory Host recall (↑/↓)

The Daemon/Split backend (`dsh --profile` with the split Client process) has a
different ↑/↓ owner, by product decision: ONE Client-root in-memory recall
authority (`src/client/history/memory-recall.ts`) created by
`startSurfaceLocalClient` OUTSIDE its surface-revision loop.

- **Owner and lifetime.** The same object is injected by identity into every
  revision's PiTui and TSP renderer: a same-PID HMR/replacement revision
  re-projects the SAME store; the OS process exiting releases it. It holds plain
  strings plus the minimal local/Host/correlation provenance of the current
  scope — no Client file, no durable cache, no mirrored Host index.
- **Scope.** The authority is scoped to the authenticated carrier identity
  (Connection generation + exact retained binding) plus the current Session id,
  or the explicit sessionless scope. The application binds that scope at every
  synchronous Session publication seam BEFORE any renderer projects it —
  including the pre-mount startup resume — and re-binds it on an official
  connection-generation rollover. A different Session or carrier CLEARS the
  outgoing list (a same-id A→B→A or a reconnect is a different scope; the Host
  identity is never inferred from an equal Session id). A same-scope remount
  keeps it. `/new` and the first deferred Session import neither the old
  Session's rows nor sessionless command history; the first prompt accepted
  after publication belongs to the actual new Session.
- **Content and order.** At most 100 newest-first trimmed strings. A local
  occurrence is a real accepted main-Composer submission (the accepted renderer
  settlement; a consecutive duplicate collapses, a non-consecutive one is legal
  history). Child-Viewer drafts, attachment-bearing inputs and pending pastes
  never enter. A proven blank ordinary Session may TEMPORARILY borrow qualified
  same-directory Host rows while its own projection is empty; borrowed rows are
  recall input, not accepted local/Session history, and never mix with own rows.
  The local/Host-seed projection has no separate byte cap or TTL; a borrowed
  answer keeps the Host's fixed 64 KiB envelope budget.
- **Host seed.** After the current Session hydrates, the application schedules
  ONE detached `piTuiHistorySearch/readSessionRecall` read for that exact scope
  and carrier (no poll). `loading` retries with 1s/2s/4s/8s… capped at 10s;
  `ready` commits the merged projection; a terminal `incomplete`/`unavailable`,
  a missing older-Host method, a denial/failure or a superseded carrier STOPS
  the flight and leaves the current list intact. Every result re-checks the
  exact Session, owner generation and carrier before committing. The Host
  answer is bounded to 100 rows and a fixed 64 KiB serialized UTF-8 budget,
  ordered by Host acceptance time (newest first), with its original text
  trimmed; empty/whitespace-only and `!` shell-mode rows are skipped whole,
  never truncated.
- **Blank-directory borrow.** Only after that same-owner Session seed is
  authoritatively `ready` with zero items, the application captures the existing
  exact Host cwd scope and makes ONE optional
  `piTuiHistorySearch/readBlankDirectoryRecall` flight. A `ready` answer binds a
  temporary Directory preference to the exact Session/cwd; `ready-empty` is a
  valid preference. `not-eligible`, terminal failure or
  an absent older-Host method preserves the empty Session-only projection.
  `loading` uses the same bounded backoff; every late answer is fenced by the
  original carrier/owner/scope. The exact cwd/source capture remains leased
  until the preference is revoked; a later cwd/source/transport invalidation
  strips the borrowed projection and re-seats the same owner's draft bookmark.
  Any own row wins without falsifying the Host's
  accepted-zero fact, but suppresses borrowing for that owner. Actual accepted
  user input from this Client, another producer, or a started Turn revokes the
  preference and borrowed rows; an empty owner then receives the normal
  Session-only reseed. A local-only command is not Host acceptance and keeps the
  preference. Borrowing does not change the Composer placeholder.
- **Merge.** Current-scope local occurrences stay first in admission order. A
  seed row whose official `rpcId` equals a local occurrence's official request
  correlation is dropped (the local original text wins and appears once). The
  remaining Host rows follow in Host order. A same-scope repeated seed REPLACES
  the previous seed rows instead of appending them; a seed for another/previous
  scope never applies. Text is never an identity: only an exact official
  correlation dedupes; only ADJACENT equal display text collapses. The bounded
  100-entry candidate window retains the occurrence identity needed by a later
  seed, so the visible projection may be shorter when adjacent rows coalesce;
  the shared cap evicts only the oldest candidate.
- **Projections.** Both renderers consume the SAME store snapshot. The PiTui
  editor stack is a disposable mirror rebuilt from that snapshot (publication,
  mount and asynchronous reseat); ordinary local recordings update the store
  and live editor together. The TSP renderer reads the snapshot directly from
  its composer's `entries` getter and reseats its browse position after a
  Host-seed replacement. A reseed while the user is browsing restores the exact
  pre-browse draft/caret; it never restores a draft across a scope publication.
- **No Client history file at all.** The Client constructs no
  `FileHistorySearchSource`, `InputHistory` writer/anchor or known-cwd set. The
  Client cwd is never a history key and a Client-local file row never seeds ↑/↓
  or Ctrl+R. The existing user-history files are left byte-for-byte untouched.

### Daemon/Split Client: Host accepted-history Ctrl+R

Ctrl+R on the Split Client searches the Host's accepted main-Composer
submissions through the private Owner-only `piTuiHistorySearch/search` and
`readText` Remotes. The Host's durable Session log is the authority; the Client
reads no history file.

- **Open capture.** ONE atomic `SessionScopeAuthority` capture fixes the
  Session identity for the open. When a Session is live, the capture subscribes
  the exact retained binding's official `workingDirectory` face BEFORE one
  official exact Session Inspector passive **ready** cut (`asOfSeq` and the
  proven effective cwd). Any relevant publication permanently invalidates the
  open, including A→B→A where the final value equals the initial one; a
  same-id binding/generation replacement, a lost token, a removed binding or a
  source replacement revokes the whole open. An ordinary Inspector `changed`
  (running/stats/other projection publications) is not a cwd change; only the
  exact `workingDirectory` face owns that revocation. A missing, failed or
  stale exact cut refuses `Directory` while leaving `Session`/`All` usable; it
  does not by itself retire the open. The capture never polls,
  compares cwd values or substitutes the Session header/status cwd or the
  Client process cwd. A sessionless Client's `All` is fenced by the same
  connection generation and, once a CONFIRMED Workspace intent exists, by the
  seat-lifetime official `workspace.follow` baseline for that exact
  WorkspaceId/path. A later status/revision/list change, a different path, a
  removal, a lost generation or a stream end retires the open; a different
  path is never grafted into the old capture.
- **Scopes and order.** `Session` filters the captured Session; `Directory`
  filters the confirmed effective Host directory; `All` is the Host-wide
  accepted history. Rows are returned newest-first by Host acceptance time;
  the Server owns the ordering, the Client never re-ranks. Rows whose event-time
  directory is unknown are absent from `Directory`, never guessed from the
  open-time cwd.
- **Blank-session default.** A current ordinary Session with a live, exact
  Session/cwd Directory preference opens Ctrl+R on `Current directory` and runs
  the same real Directory search; Session scope is never replaced by a synthetic
  empty page. If the proof arrives while an untouched Session-scoped seat is
  open, the seat adopts Directory once. Any explicit query, scope, selection
  or Retry intent makes the seat user-owned and suppresses that automatic
  adoption; a manual Directory scope is already user-owned from its admitted
  scope action, so a later `More` needs no second intent flag. Sessionless `All`
  adoption and every manual scope control are unchanged.
- **Paging.** One page is at most 25 rows. `More` reads at most one further
  page, keeps the current rows/selection/scroll while in flight and appends only
  a same-generation continuation. In PiTui, the first explicit user navigation
  to the actual loaded tail — result-list arrows/`PgDn`, a result-row press or
  a results-wheel step — requests that page when a ready continuation exists;
  another downward intent at the tail does the same, while an exhausted list
  clamps there instead of wrapping. The painted Footer `More` action remains
  available before the tail. Initial selection, partial/ready refresh, append,
  repaint, resize and park/resume never start `More` by themselves, and one
  user intent never queues a second request. The TSP renderer keeps its
  existing explicit `More`/`↓`-at-tail behavior. A query/scope replacement and a non-ready append
  clear the prior rows, selection, body and cursor; a stale continuation
  discards the chain and may perform at most ONE automatic fresh first-page
  search under a NEW query revision; a second non-ready answer surfaces
  `Retry`, which always restarts at the first page. While a `More` request is
  in flight, row selection and `Retry` are refused.
  The opaque cursor is v2: incarnation + revision + a digest of the exact
  request context + a canonical signed 64-bit SQLite row anchor, bounded by
  2048 bytes. It carries no query, path, official id or whole row, and a
  malformed/legacy/re-scoped/rebuilt anchor is `stale`, never a silently
  re-ranked page.
- **Statuses.** `searching`, `loading` (Host index warmup), `partial` (the
  healthy first cold round; see the Remote section), `incomplete`,
  `unavailable` (including `service-missing`), `denied`, `failed`, `stale`,
  `too-long` and `ready` are distinct. A non-ready answer is never rendered as
  an authoritative empty result; a query over 256 UTF-16 units is refused
  locally without an RPC.
- **Exact body.** A result row carries only a bounded preview, its exact
  UTF-16 length and content hash. Selecting a row lazily reads the body in
  bounded `readText` chunks; Copy/Restore stay disabled until the assembled
  text matches the declared length/hash. A changed length, a non-contiguous
  offset, an unterminated body, a hash mismatch or a non-ready answer fails
  closed. Copy and Restore keep their existing exact-payload semantics and
  never submit; attachment-only rows remain visible with `hasNonText`. An
  accepted Restore retires the visual/request seat but keeps the exact Remote
  scope observation through the close and re-proves it before the draft write;
  a replacement in that window writes nothing.
- **Zero file IO.** The Split Client's Ctrl+R open composes this Host read; no
  Client history file is opened, read, appended, truncated or re-inode'd, and
  the old JSONL rows are never imported into ↑/↓ or the Host search.

## Where the code lives

For implementation entry points, use the Client recall memory
(`src/client/history/memory-recall.ts`), the shared
[Remote search seat](../../src/runtime/history-search-seat.ts), and the
[Host accepted-history contract](./host-client.md#host-accepted-input-history-search-host-owned).
The repository source and tests own the evolving module and regression inventory.
