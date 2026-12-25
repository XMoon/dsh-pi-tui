# Surface contracts: workspaces, settings, plugins, input & catalog

This document consolidates the non-code-derivable Client surface invariants across workspaces, settings pages, Plugin Manager, input/completion/shell handling, and command/skill catalogs. Host business authority remains in [host-client.md](./host-client.md); focus and workspace screen leases live in [overlay-focus.md](./overlay-focus.md).

## 1. Core Interaction & Submission Surfaces

- **Quit (`exit`)**: Checks the exact current owner's official status (`working` vs idle); never treats an unobservable state as idle or maintains a second Host-running cache.
- **Pending input & queue plane**: Reconciles queued items strictly by unique operation ID (`rpcId`/`requestId`), never by text equality. A non-user `context` occurrence never enters the durable `TranscriptFolder` or acts as a user prompt.
- **Composer submission & acceptance handoff**: Explicit submit vs. queue modes are resolved once per attempt. **The ONLY normal authority that clears the committed composer draft is the Host acceptance callback** — a `committed` write outcome without that callback must retain the draft.
- **Subagent viewer**: Direct children may be interactive; nested grandchildren are read-only and never relabeled. An empty accelerated submit triggers child steer-all rather than an empty prompt.
- **Session Hub (`/tasks`, `/side list`, `/terminals`, `/term`) & Job Workspace**: Work / Side / Terminals / Team tabs share one overlay lease; Work preserves stable DSH pre-order (never re-sorted by runtime activity), terminal branches fold into the bottom Finished disclosure and Side uses the authoritative `SidechatPort` order. Filter/search/rename/disclosure choices are per-open UI state, never persisted settings. Opening Job Workspace pauses and returns to the SAME Session Hub lease, capturing one `JobInspectorState` plus retained tail only. `/terminals` (`/term`) never creates a Session without a live one, and Attach closes the Hub before dispatching through `CompanionOpenRouter`.
- **Side conversations**: A split companion opens the forked Side without main-view retention, and `/side <prompt>` in split mode delivers its first prompt through the Host session writer with a transient companion reference (never a main-view claim); when no prompt is supplied the companion pane owns the created Side for exit cleanup. A locked Side companion exposes only reply quoting (`/side quote`) and return/exit commands, keeps its pane alive after a successful cross-Pane quote, and falls back to clipboard copying on any unconfirmed or refused insertion. Main-Client exit never archives a Side already opened in a live companion pane. `SessionHubOverlay` offers the Side tab's right/fullscreen actions only while split capability is live; `Shift+F` forces fullscreen only in normal state, and stale split actions never dispatch.
- **Companion plugin panels**: Disabling split routing for a panel is only a routing preference, never plugin enablement or capability fact; the plugin-panel instance is created in its final rendering mode only after its companion renderer has attached.
- **Pickers (`/model`, `/preset`, `/web`, `/acp`, `/schedule`)**:
  - Each command owns one single Host read/write authority (e.g. `src/tui/commands/models.ts` for `/model` and `/preset`) shared by PiTUI and TSP renderers without duplicating business logic.
  - `/web`, `/acp`, and `/schedule` are sessionless local/Host management commands — they **never** create/open a Session, submit a prompt, or call a model (`/schedule <text>` is rejected).
  - `/model` and `/preset` require a live Session: in the sessionless empty state both refuse with `Select a workspace or session first (/sessions)` and open no picker; selecting a Host Workspace immediately binds a real blank Session.
- **Save Location**: Filesystem UI inside the editor/modal seat — never an agent Question, and truncated/off-frame verbs are never hit targets.
- **Task Quick**: Lightweight composer accessory band projecting Work rows, active Side conversations and on-demand running Terminals (one `TerminalPort.list()` probe per entry, never a background `watch()`), with the `➜ Open Session Hub…` tail action; any blocking owner (modal, lease, Side/Viewer switch, session switch) retires it immediately, and leaving Quick or intervening input during a probe aborts the probe and discards temporary terminal rows. Footer `tasks` counts and the `↓ view` hint remain Work-only.
- **Todo dock**: Fullscreen todo-dock clicks stay within the dock interaction loop without leaking focus to the transcript.

## 2. Session Workspace

- Sole PiTUI session browser over the shared `SessionBrowserReadOwner` (the retired PiTUI Picker is not a fallback; TSP keeps its own native Presenter over the same owner — see [../tsp/surfaces.md](../tsp/surfaces.md)).
- Browse/search/details strictly reflect Host Workspace baseline and authorized projections; `cwd` string heuristics never prove workspace membership, and unknown projections stay unknown rather than guessed.

## 3. Settings Workspace

- Single workspace lease (`src/tui/panels/settings-workspace-panel.ts`, `src/tui/commands/settings.ts`): the category rail owns category selection; right-hand Detail/specialist pages never spawn a second root lease or paint root chrome.
- **Host numeric pages & Session log upload**: Opened via explicit action (`Open…`), never accidental row click or `Tab`. Stage never writes; discard and commit keep separate admissions.
- **Web UI / ACP access / Remote access / Daemon setup (Host)**: Entered through the Rows level inside the existing Settings lease. Remote access shows the running network/reachability state, edits the next-start network preference, and copies a remote TUI login link without requiring `/web`; Save applies to the next Host start only. Daemon setup never changes runtime mode or starts/stops the active Host silently.
- **Models page**: Never infers a stored API key from a route/profile; reads directory + settings once per snapshot.
- **Account page**: Invalidations never imply credential changes; unavailable balance is **never** displayed as `0`.
- **MCP servers page**: Single Host MCP manager; a user/Host server never becomes `Plugin-owned`. Detail strictly reflects live `Server`, `State`, and tool count/attempt.
- **Computer Use page**: Binds to its explicit access port (not Plugin Manager roster) and must never render as an inert stub; state transitions repaint before accepting follow-up input.
- **Action cards Host switch**: `Settings → Conversation` ends with the official Host-profile `Action cards` switch; a Host that does not serve the `action-cards` section omits the row, and writes use the revision-and-authority-checked Host-form commit and save-feedback contract shared by the other Host switches.

## 4. Plugin Manager & Plugin Detail

- Runs inside the single Settings workspace lease via one Controller (a refused lease leaves no phantom claim).
- **Host authority**: Never invents catalog/bundle facts; `@deepseek-ai/` scope or `experimental` tags do not grant special bypass authority.
- **Default listing vs. explicit search**: `BundleInfo.listedByDefault` is a display filter, never an enablement fact; status filters never resurrect default-hidden cards.
- **Inventory read epoch**: Exclusive mutation ownership holds through the authoritative reread; pre-dispatch writes are refused and never restore into a destroyed surface.
- **Install & Update state machines**: One Controller-owned lifecycle. `cancelling` is reachable **only** from `starting`/`installing`; unconfirmed settlements are never claimed as success or auto-retried. `done` update results are historical evidence, not a frozen preview.
- **Detail & Diagnostics**: Diagnostics opens inside the shared app frame (never a second Settings category or screen owner). Git-source upgrade guidance never dispatches a mutation and never echoes full credentials/tokens.

## 5. Input, Attachments, Completion & `!` / `!!` Shell

- **Attachment path grammar**: One shared token boundary grammar everywhere; a closed quote is a complete token and does not auto-complete.
- **Input completion seat**: Backed by `createInstalledAutocompleteProvider` (single catalog, never a second completion store); live dynamic Skill wrappers are never screened out by renderer capability.
- **Session `@` completion routing**: Single frozen Host-side router based on syntactic path form (e.g. relative/absolute/Windows drive/UNC), never resolved workspace containment guesses.
- **`!` / `!!` shell input**:
  - `!` executes in the submitting Session via the application's Session-write owner and records into Session context.
  - `!!` is strictly **session-excluded**: writes zero Session events and is never visible to the model.

## 6. Surface Catalog: Commands, Skills & Standing Scope

- **Cold discovery**: The Client performs no sessionless standing catalog refresh or workspace-scoped skill read; commands and human skills are discovered through a live Session. Selecting a Host Workspace immediately binds a real blank Session, while the Host `piTuiSkills/standing` endpoint remains only for `local/3` cross-build compatibility.
- **Refresh ownership**: Every catalog refresh (`src/app/command/catalog-refresh.ts`) names its target and epoch; only the latest epoch for the current owner commits (a same-preset switch never leaks the previous workspace's skills).
- **Command-line precedence**: Genuine Host commands always win over skill wrappers. A failing source group fails loud and removes the whole group (never shadows or leaves stale rows). Line ownership is line-level (`matchEnter`).
