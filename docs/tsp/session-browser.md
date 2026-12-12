# TSP Session Browser

This contract covers the experimental TSP Session Browser: browse/search/details
over the `SessionReader`, and the guarded Resume command path. PiTui remains the
production default; TSP keeps the experimental opt-in described in
[overview.md](./overview.md).

## Scope and authority

- `SessionReader.list(currentSessionId, signal)` is the sole membership and
  ordering authority. The shared read owner keeps the complete listed main
  roster, while Browse presents only eligible rows: `origin === 'subagent'` is
  excluded, and a known `blank === true` row is excluded unless its exact accepted
  Activity sample proves Needs attention or Working. The committed current
  Session is NOT an exception: a quiet current blank has no Session row. Only its
  ONE proved official Workspace's existing New action may carry the
  `New session · Current` label; no synthetic item, hidden id or extra action
  exists. A quiet blank stays hidden even when the Client-root status view
  reports completion-unread. False and absent blank facts remain ordinary rows.
- `SessionReader.projectionBatch(rows, signal)` enriches those rows with title
  and preset facts. A missing projection remains unknown; it is never filled
  from a local transcript or a second persistence reader.
- `SessionReader.search(canonicalQuery, signal)` is the sole content-search
  authority. Its bounded page order, snippets and `hasMore` fact are consumed as
  returned. Content hits are intersected with the listed main rows; an unlisted
  ID never becomes a Browser row. All known blank rows are excluded from both local
  metadata matches and Host content results, including the rows Browse's proved
  Needs/Working exception makes visible.
- The Browser does not scan Client/Host files, read session logs, add a
  persistence format or change the `SessionReader` contract. Direct and Remote
  adapters keep their existing semantics.
- `currentSessionId` and `currentCwd` are captured from the opening subject.
  `current`, `selected` and `live` are different facts: selection never changes
  the Current marker or supplies session-transition authority.
- The internal read owner is `src/app/command/session-browser-read.ts`; snapshot
  and intent types live in `session-browser-presentation.ts`. Neutral query/
  workspace/lineage helpers are in `src/domain/session/browser.ts`. The native
  Presenter is `src/tui/tsp/session-browser.ts`, mounted through
  `src/tui/tsp/session.ts`.

## Browse, search and details

- Browse uses the Host Workspace baseline from the shared `SessionBrowserReadOwner`.
  Membership is keyed by official `workspaceId` and `sessionIds`; Client/Session
  `cwd` strings never prove membership. A valid baseline is rendered as real
  Picker Items (`workspace:<workspaceId>`) with Session children
  (`session:<sessionId>`), in Host follow order. Static `PickerGroup` headers
  are not Workspace identity or business targets. Folder item `open` reflects
  the per-open expansion state; a collapsed Folder contributes no child or
  Show more item at all, so a manual collapse also hides confirmed active rows.
  The SAME shared projection applies the Client-local Group: Workspace (default)
  keeps one Folder per registered Workspace, Tree nests a registered Workspace
  under its nearest registered ancestor by Host path spelling/segment boundary
  (`PickerItem.depth` is the actual level and an unregistered intermediate path
  creates nothing), and Flat lists the eligible corpus once with `depth: 0` and
  no Folder. The Client-local Sort is Activity (default) or Updated; the proven
  pin MRU leads both, and Updated orders the remaining rows by official
  updatedAt only. Both are in-memory for the Client root, never persisted or
  sent to the Host.
- The current Workspace starts expanded with eight ordinary rows; a
  non-current Workspace with confirmed Needs/Working/Completed unread starts expanded with those
  active rows and no ordinary history; an inactive non-current Workspace starts
  as its Folder item only, except that a legal pinned row default-opens it with
  that row and zero ordinary history. Explicit manual collapse wins. Pinned rows
  lead their Folder in official MRU order without changing Activity/status; the
  shared projection (see [surface-session.md](../architecture/surface-session.md))
  owns the exact order, watermark and quota rule. Explicit expansion of a
  non-current Workspace starts at five ordinary rows, and `Show more` adds five
  more until exhausted. Tree promotion and default expansion follow the REAL
  ancestor chain: the Current/Next branch leads its own sibling list and opens
  so its active/current/pinned descendant is visible, while an ancestor opened
  only for that descendant spends none of its OWN ordinary history quota. A
  sessionless, Host-confirmed next-create Workspace is ordered first, labelled
  `Next`, and receives the same eight-row watermark without ever becoming
  `Current`. The sessionless chooser always presents Workspace grouping and
  never writes the saved Group.
- A missing or failed Workspace baseline keeps the eligible listed roster usable
  as a flat fallback and states the single unavailable membership annotation; the
  same panel restores membership from the next fresh official baseline after a
  carrier loss (see the shared Session activity/Workspace contract in
  [host-client.md](../architecture/host-client.md)). Ambiguous membership is
  not guessed into the current Workspace.
- Workspace folder expansion is per Browser open. Search remains global and
  ignores folder expansion; clearing the query restores the same typed
  selection and expansion state. The Search cards are the ONE painted and
  keyboard-selected order; Browse items never substitute. Folder/Show-more
  operations are admitted only while the current Browse projection paints
  that exact item, so Flat or a withdrawn/collapsed target exposes none.
- Updated remains the ONE order in the honest flat unavailable-membership
  fallback; a missing baseline never substitutes Activity priority, and
  explicit Flat stays root-level at every proof state.
- A sessionless Welcome chooser opens this same Browser at its Workspace folder
  list. A retained first-submit Host refusal opens it directly in `Add
  directory` path-entry mode with the refused absolute path prefilled, after the
  submission owner restores the draft. Path entry reuses the Picker's native
  query/cursor field and exposes `Use directory` and `Cancel` actions. `Enter`
  (or the Use directory action) dispatches at most one
  command-owned `resolveWorkspace` until it settles. A rejection keeps the
  field live and the previous confirmed intent intact; successful Host
  registration commits the next-create intent and, for the chooser, returns to
  the Welcome. An ordinary Browser Add returns to Browse and still requires the
  explicit New session action.
- A row's Workspace facts come only from the official membership baseline; a
  row outside that baseline is never moved into a folder by `cwd`. Host content
  search remains the sole content authority and search results are never
  re-filtered by cwd.
- A non-empty query is canonicalized once for metadata matching and Host search:
  remove NUL, trim, cap at 500 UTF-16 code units, and avoid a dangling high
  surrogate. Metadata matches only listed-row `id`, `title`, `cwd` and `preset`
  fields; it does not locally search content or Host snippets.
- The native input keeps raw editor text and cursor separate from the canonical
  query. Ordinary Reader snapshots update results/status without rewriting the
  editor; `/sessions`/`/search` initial queries, the CLI startup query and a
  no-match typed `/resume` query are seeded once. Text edits made while the list loads — including
  whitespace-only changes that canonicalize to the existing query — take
  precedence over pending initial/direct-match intent, and canonical no-op edits
  do not restart Host search.
- Query mode uses the same native Picker identity in global Cards layout and does
  not inherit browse-folder membership. Metadata matches retain the official list
  order; Host-only results follow Host page order; overlap is deduplicated and
  carries the Host snippet. `hasMore` asks the user to refine; it does not start
  pagination.
- `search() === undefined` means content search is unavailable, not an empty Host
  page. Metadata matches remain available; with no metadata match the Presenter
  states that content search is unavailable. Thrown list/projection/search
  errors remain distinct from empty/unavailable states. Search loading/
  unavailable/error/`hasMore` status remains visible when projection enrichment
  also fails; the projection warning stays secondary.
- Browse rows show compact recent activity from `updatedAt`; Details shows full
  ISO Created/Updated timestamps. An absent `createdAt` is `Unknown`, never
  inferred from `updatedAt`.
- A native row is title-first: the sanitized non-empty title is the label, and
  only an exactly duplicated title in the ACTUAL listed set adds the short id;
  a title-less row paints its canonical short id. The full id stays in the row
  detail/Details and is never used as a match label. A grouped official child's
  detail omits the redundant Workspace path; flat fallback and Search keep the
  real source. Native clipping is client-owned, so no arbitrary-width uniqueness
  is claimed: the supported panes are checked with a real long-same-prefix case
  and the Details reader always carries the complete ID.
- Row status uses the SAME shared classification as PiTUI: Needs keeps its
  proved Question/Approval/Plan review/Late answer type, Working includes a
  positive direct-local-child count, and a non-current proved completion shows
  `Completed · unread`. A child count is not a child row, a synthetic `byId`
  running value or a total-child count. Status remains in the native row/detail
  slot, never only in Preview, and introduces no action, badge layer or page.
- `SessionSummary.formatStatus` is the Host-authoritative on-disk format state
  and is presented read-only: `Migration required` appears as one item after
  `Updated` in the row detail (kept on the content-search card branch) and in the
  Details `State` value. `current` and an absent fact add nothing; no new badge,
  fact group, control or page exists. The label is a statement, never a veto: the
  normal Resume/open path stays, and the official Host `Session.open` owns any
  migration it performs.
- The enabled Details action advertises the exact local `Details [F2]` label
  (a disabled Details keeps its plain existing label). One exact unmodified F2
  on active Browse with a legal selected Session item (the same admission as the
  Details action, including the actions-focus seat) opens the SAME reading; F2
  in a typed query with no legal target, a Folder/Show-more/New row, the
  directory path mode, Details itself, a suspended modal, a closed Browser, or
  with Shift/Alt modifiers dispatches nothing.
- Details is one read-only native Overlay Reader. Back or Esc returns to the same Picker and retains query/selection. Each OPEN reading owns a distinct Reader/
  body/scroll identity; a same-id data-only Inspector refresh keeps that SAME
  identity (it opens no second page), while a real page/selection change opens a
  new reading. No Resume action is offered from Details. When the Details target
  leaves the accepted eligible Browse/search state — including a blank-only or
  Activity eligibility revocation while the raw roster still lists it — the
  reading exits and the typed session id and picker item identity are re-anchored
  TOGETHER to the first surviving accepted row (or cleared); Enter/Footer can
  never resume a hidden id that the painted frame does not select.
- The native Browser reports its typed Session-row selection (Browse and
  Search-results rows, plus the SAME admitted id while its read-only Details
  reading is painted; a Folder, Show more, directory editor or suspended
  Browser reports none) to the SAME shared
  [`SessionBrowserReadOwner` selected-Session Inspector seam](../architecture/host-client.md#selected-session-inspector-exact-projection-read).
  The owner owns the debounce, exact read, fences and teardown; TSP starts no
  read of its own and renders only the detached projection that owner publishes.
  It reports Browse versus Search from the actual query-mode layer. An Inspector-only publication
  stores detached data and repaints ONLY a visible consumer (the selected
  Picker preview child or the Details reading) without advancing the native
  revision, invalidating a painted action token, rebinding the source or
  normalizing the selection; a suspended/hidden Browser keeps the data without a
  repaint. Normal semantic snapshots keep the existing action admission. The
  Details Reader, Action Bar, query and Resume semantics are unchanged.
- The selected Session's native side preview is a Picker CHILD subtree, never a
  `PickerItem` payload: the fixed identity/status/freshness/notice region plus
  the SAME compact P0-P3 groups PiTUI paints (Model & Context, Activity & Goal,
  Usage, and the accepted Match source). Missing goal/todo/parent/model/zero
  facts add no fake entry; relative freshness replaces ISO time here. The client
  owns `side`/`below`/`hide` placement, so no pixel position is promised. A
  non-Session selection paints a quiet empty preview and never the previous
  Session's facts. The complete facts always remain one `Details` step away.
- Details presents the shared display groups in reading order: Identity, Whole
  session, Activity, Token usage, Performance, Workspace & dates, Goal & todo,
  Lineage and, only for the accepted Search result, the Host search excerpt.
  The groups come from the SAME pure display projection the PiTUI Inspector
  consumes; the exact Inspector cut, roster, Activity fact, Workspace membership
  and accepted excerpt remain their own authorities. A missing cut keeps the
  roster/Activity/Workspace/Lineage facts and marks the cut-owned values
  unknown; legal zero, null goal and null todo record stay distinct from
  `Unknown`. Where the pane negotiated the `kv` kind each short-fact group is one
  aligned grid; where it did not, the same facts are the original muted-label
  line over the complete value line. The layout is a display choice only: the
  fact set, order, fallback wording and `State` value are identical either way,
  a value reaches the client complete (the client owns any wrapping), and the
  absence of `kv` never removes a fact, refuses the Reader or changes any other
  behavior.
- A Host search excerpt is not a grid row at any capability: it keeps its
  `Host search excerpt · <source>` head, its `Matching content` label and one
  complete wrapped text value. With no excerpt the group does not exist.
- The Picker progressively enriches the first 20 listed rows, then batches the
  remaining rows in groups of 50 after yielding. A query is sent to the Host
  after a 250 ms debounce; an equivalent canonical query does not restart it.
  List/projection/search work use `runOwned`, per-panel abort/currentness fences
  and query generations. Closing, reopening, disposing, changing subject or
  replacing a panel retires its timers and in-flight reads before a late result
  can publish.

## TSP presentation and lifecycle

- The native capability gate requires `picker`, `row`, `overlay` and `text` kinds
  plus the `scroll` feature. A pane missing any requirement receives no Session
  Browser presentation, and the Presenter emits no unsupported scroll operation.
- One native Picker key remains stable for a panel across query, folder
  expansion, projection and resize updates. A new open gets a new panel identity. Details
  body and Back identities are scoped to one reading. Event admission uses the
  current surface, rendered target, panel/page identity and offered action or
  row; the SDK exposes no authoritative frame revision, and this code does not
  claim one.
- The existing modal seat has priority. Browser, Preset and Model share one layer
  and retire one another; a modal suspends Browser input and restores the same
  read-only state when it closes. Hydration retires the Browser; shared renderer
  disposal clears the exposed Model/Preset/Browser presenters.
- Pointer selection changes only the selected typed row. Folder activation/Enter
  toggles only that Workspace; Left/Right collapse/expand it. `Show more` is a
  selectable action row whose Enter/activate reveals the next five ordinary
  history rows. None of those folder actions can fall through to Resume of a
  previously selected Session. A listed current, unarchived Session row's
  keyboard Enter or native activate closes the Browser and returns to that same
  Session, with no Resume intent and no Session switch; native `select` only
  selects, the current unarchived row has no Resume primary in the compact
  footer (an archived current row keeps Unarchive), and the Details Reader's
  Enter stays Back. A hidden quiet current blank paints no item
  and no `current` array entry; its only Current device is the existing New
  action of the SAME proved official Folder, and the existing subtitle may keep
  naming the captured current id. A valid unarchived non-current Session row
  enables the primary Resume action; an archived row uses explicit Unarchive
  and an unknown row never opens; Details stays read-only.

## Commands and Resume

- The TSP capability gate runs only after the authoritative command classifier
  selects a registered TUI command. Native availability additionally requires the
  live Session Browser Presenter. A Host-origin same-name command, extension
  command, skill wrapper or ordinary unknown slash line stays with its existing
  classifier/owner; there is no second command registry.
- `/sessions [query]` and bare `/resume` open the same Browser. `/search <query>`
  opens its global Cards view with the initial query; empty `/search` is rejected
  before listing. None of these commands creates a Session.
- `/resume <id-or-prefix>` matches against the ONE official roster of that open
  (the reader's pull result, or the push-driven official snapshot when the
  reader exposes it — never a second list) and the pure `findSessionMatch()`
  over `panel.rows` (listed main-session rows only): a full exact ID wins over
  the listed order; without one, only a UNIQUE non-empty
  `session-`/`session_`/short-id prefix starts the switch, still without a
  second list. An ambiguous prefix, an empty prefix
  (bare `session-`/`session_`), and a miss — including a subagent-only target —
  never switch: the same original text seeds the ONE global Browser search for
  the user to choose from. A manual Browser query entered while the list loads
  takes precedence and suppresses a matching typed `/resume` switch. The PiTUI
  renderer consumes the SAME `SessionBrowserReadOwner` through its own
  fullscreen Session Workspace Presenter (`TuiApp.openSessionWorkspace` +
  `src/tui/panels/session-workspace-panel.ts`), so the main-only corpus, matcher
  and query precedence are the rule on every renderer; the PiTUI side owns only
  its physical screen and Client-local presentation, never a second Reader or
  query owner. On both renderers the current, unarchived row's Enter/activate returns
  (closes the Browser) while every other listed row is the pre-existing guarded
  Resume; an archived current row uses Unarchive and an unknown one never opens; the read-owner admission and settlement contract above is unchanged.
- The native footer is ONE compact shape at every supported width: `Close`,
  `Actions` and the ONE applicable primary — `Resume` for a normal non-current
  Session row, `Unarchive` for an archived row, the Folder's `New session`
  (`· Current` only on the proved hidden-current Workspace) or `Use directory`,
  and no primary for the current unarchived row (an archived current row keeps Unarchive) or no target. A disabled Resume
  placeholder is never painted. A missing or unprovable archive fact never
  offers Resume. A Direct actual-current Session paints no Archive action
  (the shared action owner refuses with `Leave the current session before
  archiving (Direct mode)`); Unarchive stays available. A known-ready Only
  empty corpus paints no hidden Folder New; only Close and the legal no-target
  Actions remain.
- Details, Copy Session ID, Archive/Unarchive, one Pin/Unpin verb, the
  applicable Folder secondary, View Options and Add directory live in a
  same-layer Actions Picker. The frozen Session order keeps Copy, then
  Archive/Unarchive when legal, then Pin or Unpin when the accepted snapshot
  proves that verb; unknown/archived facts omit it. Pointer `select` only
  highlights; the explicit `Select`, Enter or the page-local plain `p` commits
  the ONE captured target/view revision through the existing archive action
  owner, shared clipboard policy or Client-local view owner. A pinned row paints
  the native `Pinned` muted badge, leads its Workspace group in official MRU
  order and keeps its real title-first label, Activity/status and current
  marker. Archived rows keep the `Archived · ` label and never offer Resume,
  Archive or a pin verb; `Unarchive` is their only recovery action. The
  applicable actions are omitted, not painted disabled, for the current/no-target
  states. The danger confirmation paints real native buttons with explicit
  action ids; Cancel is the initial focus, Stop & Archive is withheld once its
  exact target is no longer painted, and a stale/closed/replaced surface
  dispatches nothing.
- **Rename edits the exact painted Session title in the same native layer.** It
  opens a same-layer non-modal overlay card (the same card surface the Actions
  picker gets, so the inline transcript cannot show through the editor; no
  modal-first takeover, so Back/Close ladders are unchanged) holding ONE
  native single-line form field with the accepted raw title prefilled as the
  field's text and caret; the client's native `edit` event updates the same
  raw buffer, and the field's own attached `Cancel` and `Save` buttons (plus
  the equivalent Esc / Enter keys) carry the page's revision token through
  the shared selected-title owner. A title only a list/cache/predecessor hint
  shows is not an editable prefill; the selected exact Inspector cut's own
  value or proved null is the prefill. The original
  target/context/format/archive and current page/seat remain the write
  admission; Save does not compare the old title value. A changed
  roster/Search target, lost edit seat or genuine identity/ownership change
  makes Save stale. A proved empty title prefill stays empty. The row title
  is never optimistically rewritten; the shared read owner's post-settlement
  authoritative refresh owns the visible title and Search metadata. An empty
  title disables Save; a pending Save disables both buttons and shows the
  busy state. The editor needs the negotiated `input` and `field` kinds: a pane
  without both is offered no Rename verb at all (the other Browser commands
  stay on the base gate), never a form it cannot present. The editor has no
  footer; Tab/Shift+Tab are left to the client's native focus behaviour.
- **Fork is the same-layer publication-only action.** The native Actions page
  offers `Fork session [F]` for a painted main Session whose archive is current
  and whose format is not known migration-required; `select` only highlights,
  and `Select`, Enter or the page-local plain `f` commits the SAME shared
  admission as PiTUI. The original Browser query, selection and scroll context
  are preserved, the child is never auto-opened, and the returned
  publication/partial semantics are owned by
  [surface-session.md](../architecture/surface-session.md).
- **Registered Folder Actions are the same-layer native page.** `F3` (or the
  footer `Actions`) on a painted official Folder opens `Folder Actions` with the
  raw `Host order: n / m` in the subtitle (plus `Current/Next shown first` when
  the promotion paints it elsewhere) and `Rename workspace [R]`, `Move up [U]` /
  `Move down [D]` (each only while a legal raw-order anchor exists) and
  `Remove workspace [X]` for the verbs this composition installed. `select` and
  native `activate` only highlight; the explicit `Select`, Enter or the
  page-local plain key commits the SAME shared admission as PiTUI. Rename opens
  the same non-modal same-layer field prefilled with the raw official title
  (its own `Cancel`/`Save` buttons; Enter/Esc equivalent) and returns to Browse
  on success, keeping the edit on a real refusal. A settled Move keeps this
  menu and re-derives both directions from the real accepted order; while its
  follow has not landed the menu is NOT busy (the ACK already proved the
  write): `Back` stays legal and ends the wait, and a second Move waits. A
  Folder write in flight withholds `Back` and paints only its working label.
  Remove opens the same-layer modal danger card with the exact title/path and
  both risk lines in the body (never only the preview), `Cancel` carrying the
  initial Enter; the real `Remove` button is the ONE commit. The Folder Rename
  opens the SAME native field as the Session Rename, so the one composition
  capability gate withholds BOTH Rename verbs on a pane that negotiated
  neither `input` nor `field` while the editor-free Move/Remove stay. The
  target, anchor and next-create revocation semantics are owned by
  [surface-session.md](../architecture/surface-session.md).
- The same-layer View Options page paints three non-selectable native group
  headers (Group, Sort, Archived) over their eight candidate rows. Each group
  carries its ONE current value and the page keeps one `selected` cursor;
  `select` only highlights, while the existing Activate or explicit
  `Select`/Enter applies exactly the addressed field and returns to the SAME
  Browse query, selection and expansion. There is no Save/Apply step and no
  Host write. A non-default Group/Sort/Archive value is carried in the existing
  subtitle (the client owns its layout); Search does not imply a Browse grouping
  or order. A proven-ready Only
  empty result states `No archived sessions`, while an unknown or failed archive
  view never claims an empty archived set. `F3`/`F4` are exact
  unmodified local chords derived from `SESSION_WORKSPACE_CHORDS`; they are inert
  in the Details Reader, the directory path editor, a suspended modal and the
  page seats.
- A typed active refusal opens the same-layer Stop-and-archive confirmation:
  the exact target, the Host's real activity families, the queued-input-discard
  risk and the retained history are readable together; Cancel is the initial
  choice and dispatches nothing, and only an explicit `Stop & Archive` sends ONE
  `stopActivity:true`. When the exact target is no longer in the accepted view,
  the commit control and its admission are withheld. The archive ACK remains a
  durable archive request, never proof that work stopped or that the queue was
  retained.
- The Reader owner validates the active panel, captured subject, listed target
  and pending latch. Browser events and native typed direct matches are admitted
  only for this read's listed main rows; typed direct matching is suppressed
  when the user changed the query during listing. Both routes carry the captured
  `SessionScope`; `SessionRuntime.switchSessionOutcome(target, expectedScope)`
  checks that exact owner/generation again inside the existing transition gate
  before navigation side effects, and its SETTLED outcome is what the command
  owner reports. An accepted `requestResume` intent and a closed panel are not
  switch success: only a `committed` outcome settles the command as switched,
  while `superseded`, `cancelled`, `failed` and `indeterminate` stay distinct
  (an `indeterminate` outcome is never restored or retried automatically). The
  legacy `switchSession(target, expectedScope)` projection remains for callers
  that only consume an error string. It never opens a nested gate or trusts a
  Session ID, `Picker.current`, `selected` or a `live` badge as currentness
  authority.
- Flush, lifecycle open, publication, old-owner retirement, hydration, catalog
  refresh and reporting remain owned by the existing Session runtime. An
  open/refusal failure leaves the old owner current, keeps the Browser retryable,
  displays the failure and releases pending. Pre-publication failures preserve
  the outgoing draft; post-publication catalog/retirement failures are reported
  without rolling back the committed owner. Success is checked with the new
  owner's authoritative reread, not an optimistic notice or Picker snapshot.

## Limits

The real-client runs are `REAL_TERN_HEADLESS`, not `REAL_TERN_GUI` and not a
physical G8 acceptance. G8 visual acceptance is not claimed as complete.
Physical GUI, IME, wheel, the real OS window's theme/chrome and physical
PageUp/PageDown are outside this contract and are not claimed. Remote TSP
Resume is not claimed; no Remote L5/L6 success is established. A same-id
data-only refresh keeps the reading identity; the exact native viewport position
after a content change is not a contract (Owner-scoped deferral for a later TSP
UX specialisation). A refresh that makes the page unscrollable, breaks Back,
shows the wrong Session or lets a stale event act remains a correctness defect.

## Regression lanes

```sh
node scripts/run-test-lane.mjs product \
  test/extension/runner-remote-command-plane.vitest.ts --maxWorkers=1
node scripts/run-with-temp-root.mjs node node_modules/vitest/vitest.mjs run --config vitest.config.ts --project product test/integration/tern-tsp-runner-interactive.vitest.ts test/app/tern-tsp-command-admission.vitest.ts test/integration/tern-tsp-direct-admission.vitest.ts test/app/session-runtime-remote-owner-handoff.vitest.ts test/app/session-browser-read-owner.vitest.ts test/app/session-picker-content-search.vitest.ts test/app/session-picker-loading.vitest.ts test/tui/session-browser-format.vitest.ts test/runtime/direct/tern-tsp-session-browser-commands.vitest.ts test/app/tern-tsp-session-browser.vitest.ts test/app/tern-tsp-session-browser-direct.vitest.ts
node scripts/run-with-temp-root.mjs node node_modules/vitest/vitest.mjs run --config vitest.config.ts --project product -t '^dispose closes the SDK surface' test/app/tern-tsp-live-mount.vitest.ts
```

The unit/integration lanes cover command admission, the read owner, native wire,
Direct lifecycle and command-owner controls. Real-client Browser geometry,
pointer/keyboard and reconnect evidence is an on-demand run: use the retained
generic Pane driver with a temporary flow and record it as `REAL_TERN_HEADLESS`,
not as physical-GUI acceptance.
