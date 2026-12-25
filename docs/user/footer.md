# Footer customization

`dsh-pi-tui` has a composable Footer rather than a fixed status line.

For most users, `/footer` is the only entry point you need. It opens the Footer
layout page inside the full-screen Settings workspace
(`Appearance → Configure footer layout…`), where you can arrange builtin status
items, create your own text or command items, and place plugin-provided items
without editing YAML by hand. The page shares the Settings lease and its ONE
physical Action Bar; `Esc` or `←` on the row selector returns to the Appearance
**Rows** list (the next back key reaches the category rail) rather than opening
a second overlay.

This guide covers the user-facing Footer surface. Plugin authors should also
read [Extension API v2](../extensions/stable.md).

## Quick start

Open the editor:

```text
/footer
```

`/statusline` is an alias of `/footer` and opens the same Settings page.

A typical workflow is:

1. Select a row and press `Enter`.
2. Press `A` to open the Add picker.
3. Add builtin, custom, or extension items.
4. Use `Left` / `Right` to move an item between sides (inside the row editor;
   on the row selector `←` goes back instead).
5. Use Move Mode to reorder items.
6. Open the Item Editor to change Style, Tone, Prefix/Suffix, or Importance.
7. Return to the first page and choose **Save changes**, or press `S`. On the
   row selector `←` leaves as `Esc` does — a clean draft closes, a dirty one
   opens the Save/Discard/Keep confirmation first — and it keeps working when
   the terminal is so short that only the Action Bar fits.

The preview is rendered by the real Footer composer, so it follows the same
layout and width rules as the live Footer.

If you leave with unsaved changes, the editor asks whether to save, discard,
or keep editing. A failed settings write keeps the editor open and preserves
the draft.

## Choose a footer mode

The Footer has four top-level modes:

| Value | Meaning |
| --- | --- |
| `default` | The classic two-row native Footer. The historical `full` value is treated as the same mode where supported. |
| `compact` | Native Footer with the statistics row hidden. |
| `custom` | A user-composed `footerLayout`, normally edited through `/footer`. |
| `command` | One trusted user command owns the whole status surface. This mode is configured manually rather than selected from the ordinary `/settings` Footer picker. |

For interactive customization, use `custom`.

## The four kinds of Footer items

A custom layout can contain items from four sources.

### Builtin Item

First-party status facts such as Model, Context, Token usage, Tasks, Git branch,
run state, and version.

Builtin items may expose more than one Style.

### Custom Text

A user-owned static text value created from `/footer`.

Examples:

```text
prod
VPN
west-us
```

### Custom Command Item

A user-owned command whose cached output becomes one ordinary Footer item.

Examples:

```text
09:41
battery 82%
vpn up
```

A Custom Command Item can sit next to builtin, Custom Text, and extension
items. It does **not** replace the whole Footer.

### Extension Item

A plugin can contribute a configurable item through the Stable
`chrome.footer.item` extension slot.

Once the plugin is installed, the item appears in `/footer` and can be
shown, hidden, ordered, and placed like a builtin item.

## Using `/footer`

The editor is hierarchical rather than one large form.

### Row Selector

The first page selects a logical Footer row.

Use it to:

- enter a row;
- inspect whether there are unsaved changes;
- choose **Save changes**;
- press `S` as the save shortcut.

### Edit Row

The row is presented as one ordered list. Left and Right are placement groups,
not separate cursor modes.

Common actions:

- `Up` / `Down` — move the cursor;
- `Left` / `Right` — move the selected item between sides;
- `Space` — remove the selected item from the row;
- `A` — open the searchable Add picker;
- `M` — enter Move Mode;
- `Enter` — open the Item Editor;
- `F` — cycle an item's Style when that shortcut is available.

### Add picker

The Add picker searches labels, ids, and descriptions.

The picker lists the whole definition catalog. Adding a definition that is
already placed appends an independent second placement — this is how the
default Footer shows Performance twice (once as `latency`, once as
`speed-both`, the recent + whole-Session pair): each placement keeps its own
Style, Tone, Prefix/Suffix, and Importance.

In addition to builtin and extension items, the picker contains:

```text
+ Create Custom Text
+ Create Custom Command
```

Creating a Custom Command asks for its name, command, refresh interval,
timeout, and default tone.

### Item Editor

Depending on the selected item, the editor exposes:

- Style;
- Tone;
- Hide in TSP;
- Prefix;
- Suffix;
- Importance;
- Reset to default;
- Custom Text editing;
- Custom Command editing (command, refresh, timeout);
- Rename / Delete for user-owned custom items.

`Tone` is semantic rather than arbitrary RGB/ANSI. The Host remains responsible
for the actual terminal styling.

**Hide in TSP** is a per-placement visibility toggle for the experimental TSP
renderer. Every placement has one — builtin items, Custom Text, Custom Command,
extension items and unknown ids alike. It never affects PiTui and never deletes
the placement. The default depends on the item id: `permission-preset`,
`model` and `reasoning` default to On (hidden in TSP) because a capable TSP
composer shows those controls itself; every other id defaults to Off (shown).
The explicit value is stored as `hideInTsp: true|false` on that placement:
an explicit `false` for one of the three keeps it shown, and an explicit `true`
for any item always hides it. Two placements of the same id keep independent
toggles because the field belongs to the placement, not the definition.

The `default` and `compact` presets are fixed layouts with no per-item stored
override; the same id defaults apply to their builtin placements. To control an
individual placement, switch to a Custom layout through `/footer`. TSP reads
the setting at mount time, so a change takes effect on the next TSP start.
When the current TSP composer cannot present a control (for example an older
client without the Composer action row), the three default-On items fall back
to visible so their state is not lost — unless the placement carries an
explicit `hideInTsp: true`.

## Builtin items and styles

Builtin ids currently include:

```text
agent-preset
model
reasoning
permission-preset
sandbox-mode
approval-policy
plan-state
focus-mode
display-preset
focused-seat
view-scope
cwd
project
git-branch
run-state
queue
tasks
agents
todo
context
cache-hit
token-usage
performance
turns-steps
stats-line
version
ext:*
```

`display-preset` is the canonical display indicator for new layouts and shows
`full`, `focus`, or a future available preset. `focus-mode` remains a legacy
layout-compatibility item: it shows `focus` only when Focus is active.

`view-scope` is **retired**: the child viewer identity now renders in the
header-adjacent viewer subject bar (see below). The id remains registered and
parseable, so a saved custom layout that references it still loads, edits and
saves; the placement is inert (it renders nothing) and the Add picker no longer
offers it. It never has to be removed from a custom layout, but removing it has
no visual effect.

`ext:*` is the compatibility bridge for the legacy aggregate extension Footer
segment. First-class extension items use their own `ext:<owner>/<id>` identity.

Common builtin Style sets include:

| Item | Styles |
| --- | --- |
| Agent preset | `badge`, `compact` |
| Model | `badge`, `plain`, `compact` |
| Permission preset | `badge`, `plain`, `compact` |
| Plan state | `badge`, `plain` |
| Display preset | `plain` |
| Working directory | `short`, `basename`, `full` |
| Git branch | `plain`, `label` |
| Context | `bar`, `percent`, `full` |
| Token usage | `pi`, `io`, `total`, `compact` |
| Cache hit | `pi`, `full`, `compact` |
| Performance | `full`, `speed`, `speed-all`, `speed-both`, `latency` |
| Turns / steps | `both`, `turns`, `steps` |
| Version | `tui`, `dsh`, `both` |

The `default` preset composes two rows with a left and a right zone each.
While a subagent viewer is open the builtin `default`/`compact` presets switch
to their **viewer counterparts** (same composer, same snapshot — only the
presentation layout differs): the retired viewer identity block and the
main-only facts are gone, but the **model placement is kept**, exactly like
the main preset. The **main** preset itself is unchanged:

```text
MAIN default
row 1 left   view-scope(inert) · permission-preset · model · tasks · cwd · git-branch · ext:*
row 1 right  plan-state · display-preset
row 2 left   token-usage:pi · cache-hit:pi · performance:latency · performance:speed-both · turns-steps
row 2 right  context:full

MAIN compact
row 1 left   view-scope(inert) · permission-preset · plan-state · model · tasks · cwd · git-branch · context · turns-steps · ext:*

CHILD viewer default
row 1 left   permission-preset · model · agent-preset · cwd · git-branch
row 1 right  display-preset
row 2 left   token-usage:pi · cache-hit:pi · performance:latency · performance:speed-both · turns-steps
row 2 right  context:full

CHILD viewer compact
row 1 left   permission-preset · model · agent-preset · cwd · git-branch · context · turns-steps
```

A **custom** layout (and a command surface) is never swapped: it renders
exactly as configured on both subjects. The child model therefore shows in the
footer AND in the subject bar — that duplication is intended: the bar is the
always-visible core identity, while the footer keeps its full existing model
capability (format, responsive compact/drop and `/footer` configuration).

Items of one zone are joined with two spaces; the right zone renders flush
right. The second row decomposes the pi-vocabulary stats line into real
semantic placements: session cumulative usage and the cache-hit share, then
model performance plus the turn/step counters, while the context pressure
renders in its full `used/window (percent)` form. The session lifetime LLM
wall time is still accumulated and remains visible on the Settings/About
statistics rows, but it is not part of the default Footer.

The Performance item owns five styles, all fed by the Host's own
`piTuiPerformance` projection (independent of how much history the terminal
has paged):

```text
full        TTFB 7.7s · R5 116 tok/s      average time-to-first-token + recent rate
speed       R5 116 tok/s                  the recent rate (last five eligible steps of the current route)
speed-all   All 44 tok/s                  the whole-Session rate (every eligible step)
speed-both  R5 116 · All 44 tok/s         the default speed placement (both scopes, ONE unit)
latency     TTFB 7.7s                     the average time-to-first-token
```

`R5` is the weighted model-request rate over the last five eligible completed
steps of the current provider/model route (a route change starts a clean
window); `All` is the same rate over every eligible step of the Session. An
unanswered fact is omitted rather than shown as a zero: with no eligible
sample the format renders nothing and the item drops by its own importance.
Under width pressure the stats row compacts first — `speed-both` collapses to
its leading fact (`R5 116t/s`, or `All 44t/s` when no recent sample exists) —
then drops the lowest-importance placements. A layout saved before these
styles existed keeps loading unchanged: `speed` keeps meaning the recent rate
and `full`/`stats-line` keep their TTFB + recent-rate shape.

Omitting `format` keeps that item's default Style.

The selected Style is a persisted preference. On a narrow terminal the runtime
may render a shorter density form to preserve more useful information; that
does not rewrite the saved Style.

## Fullscreen Footer navigation

In the default PiTui **Fullscreen** surface, two builtin Footer placements are
also navigation affordances while they are completely visible and owned by the
displayed subject:

- a click on the `model` placement opens the same model picker as `/model`.
  In a fullscreen side conversation this opens the picker for that Side Session
  and writes its own model selection; the Main Session's pending selection and
  welcome state stay untouched;
- a click on the `tasks` placement opens the same Full Task Center as `/tasks`
  (not the Task Quick band — the `↓ view` hint keeps its own separate keyboard
  meaning). The `tasks` placement remains Main-only.

The whole visible placement is the target, including a configured prefix or
suffix. The Footer is otherwise unchanged: no new row, no background, hover,
button frame or badge, and the existing tones stay authoritative.

A placement that the responsive rules dropped, compacted away or truncated is
not clickable. Neither are separators, the right-alignment gap, the transient
Host instruction row (never clickable), whole-footer command output, a custom
or extension item (even one that spells the same words), the Regular/Main
surface, or the Footer of a viewed child Session (the read-only restriction
applies only to the Subagent Viewer). A blocking Question, Approval or Save
prompt, an open picker/overlay, and the Task Quick band block Footer clicks
while they are in front. A press whose frame changed before release
(resize, layout or subject switch, a repaint that moved the item) is dropped
instead of acting on the new frame.

While an exit confirmation or Leader which-key hint is active, the Host
instruction temporarily replaces the Footer's LAST visible physical row; the
original row returns when the hint clears, so the Footer never changes height
and the surrounding Editor does not jump. The instruction itself is not
clickable, and it does not change any item or command output — a covered
placement is only temporarily not painted. An otherwise empty Footer paints
just the one-line instruction so the exit confirmation stays visible. See
[design-language.md](../architecture/design-language.md#12-surface-archetypes)
(the Status bar archetype) for the durable layout rule.

## Viewer subject bar

The child viewer identity is NOT a Footer item and is NOT configurable through
`/footer`. When the mounted viewer displays a child session, the TUI renders
one pinned row directly under the global header:

```text
‹ back  reviewer · Audit ownership     ● running   deepseek/v4 @high
```

- `‹ back` is a navigation affordance: Esc exits the viewer, and in FULLSCREEN
  the painted glyph cells are themselves clickable — a press/release on the
  `‹ back` (narrow `‹`) cells runs the SAME viewer Esc exit, so the whole
  lifecycle (main draft, child ingress release, display-subject commit,
  scroll/focus) is the existing one. Exactly the painted glyph cells are
  navigable (the label, model and padding stay inert); a child switch, viewer
  exit, resize or a capturing modal between press and release drops the
  gesture, and regular mode enables no mouse capture at all.
- The child label, its `● running` / `○ inactive` activity and its real
  `provider/model @effort` come from the child's own committed SessionStatus
  (the same atomic `StatusSnapshot` the Footer composes from). An unavailable
  child model renders `model ?` — the parent model is never substituted.
- The child's own session title is shown only when it exists and names the
  displayed child.
- On the main subject the bar is absent (zero rows). In fullscreen it is
  pinned (`shrink: 0`) and never scrolls with the transcript; in regular mode
  it flows with the terminal scrollback like the rest of the document.
- Narrow terminals drop information in a fixed order: the optional title
  first, then the label is trimmed (keeping at least 6 cells), then the
  activity words collapse to a marker, then `back` collapses to `‹`, then
  `@effort`, then `provider/`, and the model id is ellipsized last.

Because the bar is an independent, always-visible core identity, the builtin
child Footer layouts KEEP their `model` placement: the same model may appear
in both places, and that is intended. The bar and the footer read the same
`StatusSnapshot.composition.model` (never a second model state, never the
parent's model), while each applies its own degradation strategy.

In a fullscreen side conversation the same pinned row carries the Side identity
and its parent-main status instead of a child identity:

```text
‹ back · Side · Fix the flaky test · Main: ‣ Waiting · Alt+S
```

The segments join with ` · ` (dim): `‹ back` and `Side` (bold), the optional
Side title, `Main: ‣ Waiting` (warning), `Main: ‣ Running` (primary, with the
elapsed seconds while visible), or `Main: idle` (muted), and the dynamic
`app.side.toggle` key hint (`Alt+S` by default). Clicking the painted `‹ back`
cells or pressing `Alt+S` leaves the Side and returns to the parent main
draft; `/back` (alias `/main`) is the typed equivalent. `Alt+S` also switches
from Main back to the most recently active Side when one exists. A blocking
modal, Question, Approval, Save prompt, or open overlay blocks the toggle and
the `‹ back` click. On an idle Side, Esc (once or repeatedly) is a no-op and
does not open Rewind or cancel background Main work; Esc still closes an open
overlay first. Narrow widths shorten the title in the middle, then omit the
hint/elapsed, then omit `Main: idle`; `Main: ‣ Waiting` is kept ahead of the
title, down to the 44-column floor.

## Custom Text items

Create a Custom Text item from the Add picker:

```text
/footer
→ select row
→ A
→ + Create Custom Text
```

A Custom Text definition belongs to the USER settings layer and uses the
`user:*` id namespace.

A hand-written equivalent looks like:

```yaml
footer: custom

footerCustomItems:
  - schemaVersion: 1
    id: user:environment
    kind: text
    text: prod
    tone: warning

footerLayout:
  schemaVersion: 1
  rows:
    - left:
        - id: model
        - id: user:environment
      right:
        - id: context
```

The custom definition and its placement are separate facts:

- `footerCustomItems` defines what `user:environment` is;
- `footerLayout` decides whether it is visible, where it appears, and whether
  the placement overrides its Tone / Prefix / Suffix / Importance.

Deleting or renaming a custom item through `/footer` also updates the managed
layout references.

## Custom Command Items

Create one from:

```text
/footer
→ select row
→ A
→ + Create Custom Command
```

A Custom Command Item is an ordinary one-line Footer item backed by a local
command.

Example:

```yaml
footer: custom

footerCustomItems:
  - schemaVersion: 1
    id: user:clock
    kind: command
    command: "date '+%H:%M'"
    refreshIntervalMs: 5000
    timeoutMs: 300
    tone: textDim

footerLayout:
  schemaVersion: 1
  rows:
    - left:
        - id: model
        - id: git-branch
      right:
        - id: user:clock
        - id: context
```

The current defaults are:

| Setting | Default / bounds |
| --- | --- |
| `refreshIntervalMs` | default 5000 ms; runtime minimum 1000 ms |
| `timeoutMs` | default 300 ms; runtime range 1..1000 ms |
| rows contributed by one item | exactly 1 |

The cached value is the **first non-empty sanitized stdout line**.

An unsaved command draft is never executed. The configurator can show a
placeholder while editing, but execution starts only after the settings write
succeeds and the committed item is actually authorized and visible.

If an item is hidden, removed, renamed, deleted, or no longer part of the
rendered layout, its per-item runner is stopped and its cache is cleared.

Changing a saved command invalidates the previous generation and starts the new
configuration promptly; stale output from the old process cannot overwrite the
new value.

### Command examples

The exact shell is platform-dependent. On a POSIX shell, simple examples are:

```sh
date '+%H:%M'
```

```sh
git branch --show-current
```

```sh
printf 'vpn up\n'
```

Keep Footer commands fast. A Footer is chrome, not a task runner.

For expensive information, prefer a cheap cached helper command or a plugin
that maintains its own state and only publishes plain Footer data.

## Custom Command Item vs whole-footer command

These are intentionally different features.

| | Custom Command Item | Whole-footer command |
| --- | --- | --- |
| Created in `/footer` | Yes | No |
| Replaces the whole Footer | No | Yes |
| Mixes with builtin items | Yes | No |
| Multiple commands | Multiple items may coexist | One surface command |
| Output rows | One item line | Configurable whole-surface rows |
| Native layout | Still the active layout | Used as fallback |
| Typical use | Clock, branch helper, VPN/battery/build status | Fully custom status-line renderer |

Use a **Custom Command Item** when you only need one dynamic fact.

Use **whole-footer command mode** when you deliberately want to own the entire
status surface.

## Whole-footer command

Whole-footer command mode is configured in the USER settings layer:

```yaml
footer: command

footerCommand:
  schemaVersion: 1
  command: "~/.config/dsh/statusline.sh"
  timeoutMs: 300
  refreshIntervalMs: 1000
  maxRows: 1
```

Current bounds are:

| Setting | Default / bounds |
| --- | --- |
| `refreshIntervalMs` | default 1000 ms; minimum 1000 ms |
| `timeoutMs` | default 300 ms; range 1..1000 ms |
| `maxRows` | default 1; range 1..2 |

The command receives a safe JSON status snapshot on stdin and writes the
surface text to stdout.

Stdout is sanitized before rendering. The Footer accepts the supported styling
subset rather than arbitrary terminal control sequences.

If the command is unavailable, invalid, times out, exits unsuccessfully, or
produces no usable output, the TUI falls back to the native Footer surface.

The Host instruction surface remains Host-owned; a command Footer cannot take
over exit/cancellation instructions. While a Host instruction is active, it
temporarily replaces the last visible command row, so the command Footer keeps
its current height; the command output itself is unchanged and the covered row
returns when the hint clears. See the
[design-language Status bar rule](../architecture/design-language.md#12-surface-archetypes).

## Status JSON on stdin

Custom Command Items and the whole-footer command use the same safe status
projection.

The v1 payload has these top-level sections:

```text
schemaVersion
surface
view
composition
access
collaboration
interaction
workspace
activity
usage
host
```

`collaboration` currently carries only `plan`. For example, `workspace.cwd`
is the current display subject's working directory, while
`composition.model` describes the current model when known.

`FooterCommandInputV1.view.subject` is one of `"main"`, `"subagent"`, or
`"side"`. While a side conversation is displayed, `activity`, `workspace`,
`composition`, `access`, and `usage` describe that Side Session (its own
activity, compaction, and queued count); they never describe the hidden main
Session.

The payload deliberately contains no:

- secrets;
- credentials;
- raw user prompts;
- tool arguments;
- environment dump;
- raw Session events.

A small POSIX example using `jq`:

```sh
#!/bin/sh
payload=$(cat)
cwd=$(printf '%s' "$payload" | jq -r '.workspace.cwd // "-"')
model=$(printf '%s' "$payload" | jq -r '.composition.model.id // "-"')
printf '%s · %s\n' "$model" "$cwd"
```

The protocol is versioned with `schemaVersion: 1`. The interaction projection
uses the canonical `displayPreset` value; scripts should tolerate optional
facts being absent.

## Extension-provided Footer items

Plugins can contribute first-class configurable Footer items through the Stable
extension API:

```text
@xmoon76/dsh-pi-tui/extensions
```

and the slot:

```text
chrome.footer.item
```

From the user's point of view:

- the installed plugin's item appears in `/footer`;
- it can be shown or hidden;
- it can move between Left and Right;
- it can be reordered with builtin and custom items;
- an unloaded plugin leaves the persisted layout reference intact;
- reloading the same plugin can restore the item automatically.

The persisted identity is a canonical key such as:

```text
ext:plugin-name/quota
```

Users normally do not need to write that key by hand.

Extension Footer items are plain Host-rendered data. They do not receive direct
terminal ownership, arbitrary ANSI, cursor control, shell execution, or
keyboard focus through this slot.

Plugin authors should use the full contract in
[Extension API v2](../extensions/stable.md) rather than copying internal TUI code.

## Responsive and narrow-terminal behavior

The Footer is responsive.

For native layouts, width pressure follows this general order:

```text
preferred presentation
→ compact presentation where the item supports one
→ drop lower-importance items
→ safe truncation as the final fallback
```

This means a saved item can become shorter or disappear temporarily when the
terminal is narrow.

That is presentation only:

- the saved Style is not changed;
- the item is not deleted from the layout;
- widening the terminal restores richer output when space is available.

A layout currently contains one or two logical rows. Physical wrapping is
bounded by the Footer's surface budget so Footer chrome cannot grow without
limit and crowd the transcript/editor off screen.

## Experimental TSP renderer compatibility

The experimental TSP renderer (`DSH_PI_TUI_RENDERER=tsp`) reads the SAME
persisted footer settings as the default PiTui renderer — there is no second
`/footer`, no TSP-specific settings key, and nothing to configure twice.

Compatibility is read-only and applied once per TSP start:

| Setting | TSP behavior |
| --- | --- |
| `footer: default` / `full` | The two native status rows, unchanged. |
| `footer: compact` | ONE native status row (the TSP compact preset: permission, cwd, git, run on the left; plan, tasks, context on the right). |
| `footer: custom` (valid layout) | The persisted 1–2 row layout: builtin items and Custom Text render at their saved placement, Style, Tone, Prefix/Suffix and Importance. A duplicated item id keeps one segment per placement. |
| `footer: custom` (invalid layout) | The default two rows plus a dock notice; the saved layout is preserved untouched. |
| `footer: command` | Never executed in TSP. The persisted `footerFallbackMode` native layout is shown instead (default/compact/custom), with a one-time dock notice. |
| Hide in TSP (per placement) | Every builtin, USER, extension and unknown placement has its own toggle. `permission-preset`, `model` and `reasoning` default to hidden; every other id defaults to shown. An explicit value always wins. A hidden unmatched placement is omitted before the `Unavailable` build, so it produces no marker and no empty row. |
| Custom Command items (`kind: command`) | Not executed. Their placement shows `Unavailable: <name>` with a one-time notice. |
| Extension Footer items (`ext:*`, `ext:<owner>/<id>`) | Not available in TSP. Their placement shows `Unavailable: extension` with a one-time notice. |
| Custom row `separator` | Not supported by the native status rows. Standard spacing is used and a one-time notice states it; the setting is preserved. |
| `view-scope` | Retired inert item: renders nothing, never an error. |

Rules that follow from the read-only projection:

- **Boot-time snapshot.** The footer config is read once when the TSP process
  mounts. Changing footer settings from outside (or editing the settings file)
  requires restarting the TSP session to take effect; PiTui's `/footer` and
  `/reload` behavior is unchanged.
- **Settings are never rewritten.** An unsupported mode or item degrades to a
  native fallback plus a dock notice — the persisted document is preserved
  byte-for-byte.
- **Trust boundary unchanged.** Custom Command items and the whole-footer
  command keep their USER-layer trust rules; TSP executes none of them, so a
  project-layer config can never trigger execution through the TSP renderer.
- **Unknown `user:*` references and unknown ids** show `Unavailable: item` at
  their placement instead of being silently dropped or guessed.
- `/footer` and `/statusline` remain PiTui-only configurators; they are not
  reachable inside a TSP session.
- The first-party `tasks` status segment is the ONE exception to the read-only
  statusline: when its fact is present and the Work Hub is reachable, clicking
  that visible segment opens the SAME read-only Work Hub as `/tasks`. Every
  other builtin, Custom and extension segment stays status-only (the native
  Model control belongs to the Composer). See
  [TSP Work Hub](../tsp/surfaces.md#work-hub).
- Very short panes (roughly under six rows) remain a known limitation for the
  whole dock; this is not a footer-config loss.

## Raw settings reference

Most users should prefer `/footer`. The raw settings form is useful for
dotfile management or debugging.

### Native custom layout

```yaml
footer: custom

footerLayout:
  schemaVersion: 1
  rows:
    - left:
        - id: agent-preset
          format: compact
        - id: model
        - id: project
        - id: context
          format: full
      right:
        - id: display-preset
      separator:
        text: " │ "
        tone: textDim
```

Each item reference may also carry supported placement overrides such as Tone,
Prefix, Suffix, Importance, and `hideInTsp` (TSP-only placement visibility).
For example:

```yaml
footerLayout:
  schemaVersion: 1
  rows:
    - left:
        - id: permission-preset  # absent == default true (hidden in TSP)
        - id: model
          hideInTsp: false       # explicit false: show in TSP
        - id: reasoning
          hideInTsp: true        # explicit true: always hide in TSP
        - id: cwd
          hideInTsp: true        # every id supports the toggle
      right:
        - id: context
        - id: context
          hideInTsp: true        # duplicate placement, independent toggle
```

Invalid layouts fail soft rather than preventing the TUI from starting.

### Custom definitions

Custom definitions are stored separately from layout references:

```yaml
footerCustomItems:
  - schemaVersion: 1
    id: user:environment
    kind: text
    text: prod

  - schemaVersion: 1
    id: user:clock
    kind: command
    command: "date '+%H:%M'"
    refreshIntervalMs: 5000
    timeoutMs: 300
```

Keeping definition and placement separate lets the same custom definition
survive show/hide/reorder operations without changing what it means.

## Security model

Footer commands are executable local code. Treat them like shell scripts you
chose to run yourself.

The important trust boundary is:

> Repository or project settings must not be able to silently turn Footer
> configuration into shell execution.

For whole-footer command mode, both the mode and command must be owned by the
USER settings layer.

For Custom Command Items, a command definition must be USER-owned and committed,
the USER's current Footer mode/layout must authorize it, and the item must also
be part of the currently rendered layout.

As a result:

- a project cannot provide a command string for execution;
- a project cannot resurrect a dormant command left in USER settings;
- an unsaved `/footer` draft never executes;
- a failed save never executes the draft;
- hiding/removing an item stops its runner;
- whole-footer command mode suspends per-item command runners.

The stdin payload is intentionally free of secrets and prompts, but this does
**not** sandbox the command itself. A local command still runs with the
permissions and environment available to the TUI process.

Keep commands small, auditable, and side-effect-free whenever possible.

## Troubleshooting

### My Custom Command shows nothing

Check, in order:

1. The item was actually saved.
2. `footer` is using the layout that contains the item.
3. The item is present in the currently rendered layout.
4. The command exits successfully.
5. It prints at least one non-empty stdout line.
6. It finishes before `timeoutMs`.
7. Its output is not only unsupported terminal control data.

Prefer testing the command directly in the same shell environment first.

### The command ran in my shell but not from a project config

That is expected.

Executable Footer commands are USER-trusted configuration. Repository/project
configuration is intentionally unable to trigger shell execution.

### An item disappears when I resize the terminal

That is expected responsive behavior.

Builtin items may compact first; lower-importance items may then be omitted
until more width is available. The saved layout is unchanged.

### A plugin Footer item disappeared

The plugin may be unloaded or unavailable.

The layout reference is preserved. Re-enabling/reloading the same plugin can
restore its item without rebuilding the layout.

### I changed a Style but narrow output looks different

Style is the saved preferred presentation. Runtime density may choose a shorter
form under width pressure without modifying that preference.

## Plugin authors

Do not import repository-private TUI internals to add a Footer item.

Use the Stable package boundary:

```text
@xmoon76/dsh-pi-tui/extensions
```

and feature-detect the configurable Footer item capability before relying on
it.

See [Extension API v2](../extensions/stable.md) for the authoritative registration,
ownership, lifecycle, HMR identity, sanitization, and compatibility contract.
