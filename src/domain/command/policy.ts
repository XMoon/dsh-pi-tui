/**
 * The transport/UI-neutral command-line policy (plan §27 / TS8-F3): which slash
 * lines the TUI owns locally, which need no session, which lines are local for
 * attachment purposes, and the ONE semantic line classification every dispatch
 * gate consumes.
 *
 * Pure and Host-free (structural inputs plus DSH's own `parseCommand`), so the
 * dispatch gates are testable headless and the presentation/submission paths
 * share ONE classification. The application/submission-facing half (the
 * image-rejection gate and the delivery resolver) lives in
 * `app/submission/command-policy.ts`; the destructive-shell predicate lives in
 * `domain/shell/danger.ts`.
 *
 * The AUTHORITATIVE Host-name fact stays an explicit input
 * ({@link CommandLineClassificationFacts.hostOriginClaim}); this domain never
 * derives Host authority from the effective claim union (which also carries the
 * Client's own TUI registrations).
 * @module @xmoon76/dsh-pi-tui/domain/command/policy
 */

import { parseCommand } from '@deepseek-ai/dsh-commands'
/**
 * Slash commands that need no session: before the first user message
 * (deferred start) they run locally without creating one. Everything else
 * dispatches through `commands.execute`, which creates the session lazily
 * (the command line IS the first user input). Commands in this set must
 * tolerate `liveAgent === undefined` in their handlers.
 *
 * Exported for the headless suite: the gate is exactly where a sessionless
 * command silently starts creating sessions again.
 */
export const SESSIONLESS_COMMANDS = new Set([
  'display', 'exit', 'focus', 'footer', 'settings', 'attach', 'image', 'login', 'logout', 'model', 'reload',
  'sessions', 'resume', 'search', 'new', 'fork', 'rewind', 'preset', 'keybindings', 'plugins',
  // `/web` (M5-W PR-C) controls the Split Host's official Web frontend from the
  // Client. It must answer before any Session exists (the Web frontend is a
  // Host feature, not a conversation), so a first-boot `/web` never creates a
  // Session and never submits a prompt.
  'web',
  // `/acp` (PO-5E) is the SAME kind of Split-Client quick control for the local
  // ACP v1 listener: it must answer before any Session exists and never creates
  // one just to toggle a Host feature.
  'acp',
  // `/quit` is `/exit`'s canonical command alias (the runner registers
  // /exit → /quit); before a session exists both must exit WITHOUT creating
  // one — the alias must not silently drift out of the sessionless set
  // (PR5 supplement §6: sessionless alias parity, locked by the policy
  // guard test).
  'quit',
  // `/statusline` is the approved alias of `/footer` (same configurator,
  // other-agent muscle memory) — it rides the same ownership sets, so it
  // executes locally, never steers, and works before any session exists.
  'statusline',
  // `/status` is the approved alias of `/settings` (same handler/focus): it
  // is sessionless exactly like its primary, and stays in LOCAL_COMMANDS.
  'status',
  // `/view-image` (Image UX PR2) lists the CURRENT mounted transcript window
  // and opens the Client-local read-only Viewer: it never needs a Session and
  // must not create one on a first-boot invocation.
  'view-image',
  // `/deliverables` (Delivered files PR1) browses the CURRENT display subject's
  // delivered files. With no session it must answer "No delivered files"
  // directly instead of creating a Session just to say so.
  'deliverables',
  // `/card` (Action Cards) is a Client-local PiTui overlay/action entry.
  'card',
  // `/reload-client` (M4 PR4) reloads the split Client PROCESS from the
  // installed build — it never needs a Session and must not create one on a
  // first-boot invocation (a sessionless split Client is a legal reload).
  'reload-client',
  // `/schedule` (S5-PR4) opens the Host-wide Schedule manager. It must answer
  // before any Session exists: managing Host tasks never creates or opens one.
  'schedule',
  // `/queue` (PR-Q) opens the per-occurrence pending-input manager. It must
  // answer before any Session exists (the panel then states the empty state)
  // and never creates a Session just to show it.
  'queue',
  // `/auto-resume` opens the Host-wide optional Session auto-resume decision
  // overlay. It must answer before any Session exists and never creates one.
  'auto-resume',
  // `/terminals` opens the PiTui Session terminal manager overlay. With no
  // active Session it answers a notice and never creates one just to say so.
  'terminals', 'term',
  // `/side` (including `/side list` and `/side quote`) is a PiTui local entry
  // with its own live-session guards: it must answer sessionlessly instead of
  // creating an empty Session just to report there is none.
  'side',
  // `/worktree` is a PiTui local entry over the live Main Session binding: it
  // must answer sessionlessly instead of creating a Session just to refuse.
  'worktree',
])

/**
 * Sessionless commands that are IMMEDIATE controls: they do not depend on the
 * Session identity a pending navigation will publish.
 *
 * - `/exit` / `/quit`: the user's quit must not wait for a navigation; a
 *   stuck Workspace pre-selection would otherwise hang the slash exit.
 * - `/reload-client`: its safety decision reads the live facts synchronously
 *   and must be made at request time. Deferring it past the transition would
 *   re-judge the request after `pending` cleared and reload a Client the
 *   in-flight-transition policy was refusing.
 *
 * The submission transition fence must never defer these behind an unsettled
 * navigation (it would change the control's decision point).
 */
export const IMMEDIATE_SESSIONLESS_COMMANDS = new Set(['exit', 'quit', 'reload-client'])

/**
 * Session-navigation entries whose SESSIONLESS local route is their OWN
 * admission: `/new`'s single-flight marker, the session-browser picker
 * (`/sessions`, `/resume`, `/search`) and the `/fork`/`/rewind` entries.
 *
 * The submission transition fence defers a sessionless-capable command until a
 * pending Session transition settles, so the route decision sees the settled
 * surface. These names are the navigation authority themselves and must run
 * IMMEDIATELY: their own guard answers the pending transition (a deferred
 * `/new` would no longer be the documented "already starting" refusal — it
 * would create a SECOND Session after the first settled), and their
 * sessionless effects (a picker, an explicit refusal) are visible without a
 * command card.
 */
export const SESSION_NAVIGATION_COMMANDS = new Set([
  'new', 'sessions', 'resume', 'search', 'fork', 'rewind',
])

/**
 * The LOCAL-execute command set (PR5 v2 §1C-6 narrows its semantic role):
 * TUI-owned UI/control names AND core control names the TUI dispatches but
 * does not register (/kill). It remains the STATIC policy surface —
 * reserved-name validation, the extension collision catalog
 * (HOST_COMMAND_CATALOG), and the fallback term of the line classifier
 * when no LIVE Client-registry test was supplied. It is NOT by itself an
 * answer to "who owns this production line": ownership comes from the
 * live sources (the genuine Host-origin descriptors, the Client registry,
 * the extension registry, the skill-wrapper state) through
 * {@link classifyCommandLine}.
 *
 * `/kill` is the explicit example of the rule and its DISPOSITION is
 * deliberate: it has NO live Client registration (and no handler anywhere in
 * this surface), so it is NOT a TUI-owned line and this set must never be
 * consulted to decide ownership. What actually happens to a typed `/kill ...`
 * follows the ordinary precedence, in this order: a genuine Host claim decides
 * per that descriptor; a genuine Host NAME that resolves while its exact line
 * is NOT claimed makes the line an ordinary submission; and only a name
 * nothing owns keeps the command plane's resolution chance (the final,
 * session-scoped catalog may still provide it). It stays in this set for
 * reserved-name validation and the extension collision catalog only.
 */
export const LOCAL_COMMANDS = new Set([
  'side', 'back', 'main',
  'copy', 'display', 'exit', 'export', 'focus', 'footer', 'fork', 'attach', 'image', 'keybindings', 'kill', 'login', 'logout',
  'model', 'new', 'preset', 'plugins', 'quit', 'reload', 'rename', 'resume', 'rewind',
  'search', 'sessions', 'settings', 'skill', 'status', 'subagents', 'tasks',
  'title', 'transcript', 'yolo',
  // `/web` (M5-W PR-C) is a Client-local control entry: it is reserved for this
  // surface (no plugin may shadow it) and it is never a Host/model line.
  'web',
  // `/acp` (PO-5E) is the same Client-local control entry for the local ACP
  // listener. It performs an explicit Host mutation, so it is NOT in
  // READ_ONLY_LOCAL_COMMANDS.
  'acp',
  // Image UX PR2: `/view-image` is a Client-local transcript presentation
  // command (mounted window → PiTui picker/Viewer), never a Host/model line.
  'view-image',
  // Delivered files PR1: `/deliverables` is a Client-local transcript
  // presentation command (selected Folder → PiTui overlay), never a Host line.
  'deliverables',
  // `/card` opens the Action Card overlay or dispatches one explicit card act.
  'card',
  // `/statusline` — the approved alias of `/footer`; `/status` is the
  // `/settings` alias (see the registration comments: both pairings are
  // explicit aliases, and the near-synonym rule stays for NEW commands).
  'statusline',
  // `/reload-client` (M4 PR4) is the Client-local PROCESS reload. It is a
  // reserved local name (plugins can never shadow it) and is NOT the
  // catalog/settings `/reload`, which keeps its own unchanged semantics.
  'reload-client',
  // `/schedule` (S5-PR4) is a reserved local name: it opens the Client's ONE
  // Schedule workspace and is never a Host/model line. Its panel performs
  // Host writes only through the controller's owned, confirmed operations.
  'schedule',
  // `/queue` (PR-Q) is a reserved local name: it opens the Client's ONE
  // per-occurrence pending-input manager. Its panel performs the official
  // queue edit/remove only through the controller's confirmed operations;
  // the command itself never writes.
  'queue',
  // `/auto-resume` is a Client-local PiTui overlay entry over the optional
  // official Host Session auto-resume port; never a Host/model line.
  'auto-resume',
  // `/terminals` is a Client-local PiTui overlay entry over the shared Host
  // terminal controller port; never a Host/model line.
  'terminals', 'term',
  // `/worktree` is a Client-local PiTui overlay entry over the optional Host
  // worktreeUi capability; it creates no Session and writes only through the
  // Worktree controller's explicit actions.
  'worktree',
])

/**
 * The STATIC host-owned command catalog (P1-04): the ownership sets
 * (LOCAL_COMMANDS and SESSIONLESS_COMMANDS — the TUI's own local/UI command
 * names, including the ones `registerTuiCommands` registers, plus core
 * commands such as /kill that the TUI does not register but dispatches
 * locally) and `/plan`. A plugin command contribution is validated against
 * this fixed catalog at register time: an exact or near-synonym collision is
 * rejected loudly, so a plugin can never shadow a built-in command. Names
 * that only the CURRENT host catalog owns (session-scoped or dynamically
 * registered commands) are not in this set — those collisions surface at
 * candidate synthesis time instead.
 */
export const HOST_COMMAND_CATALOG: ReadonlySet<string> = new Set([
  ...LOCAL_COMMANDS,
  ...SESSIONLESS_COMMANDS,
  // `/plan` is handled specially by the runner (bare form toggles plan mode)
  // and must remain host-owned even though it is not registered by the TUI
  // command list.
  'plan',
])

/**
 * PR5 v2 §1C-5: ONE semantic classification of a parsed slash line. Every
 * sibling consumer (busy delivery, early echo, attachment policy, the
 * command-plane route, the Host-vs-Client collision decision) consumes THIS
 * result instead of independently re-inferring authority from registry
 * membership, claim unions or static name lists.
 */
export type CommandLineClassification =
  | { readonly kind: 'host-command'; readonly attachments: boolean }
  | { readonly kind: 'client-command'; readonly source: 'tui' | 'extension' }
  | { readonly kind: 'skill-invocation' }
  | { readonly kind: 'ordinary-submission'; readonly hostNameReserved: boolean }

/** The Host-origin claim of one exact line as this neutral domain sees it:
 * `undefined` = no genuine Host command owns the name; `claimed:false` = Host
 * owns the name but not this line. The stable root's `HostCommandClaim` is
 * structurally identical, so callers pass it without a cast. */
export type CommandLineHostClaim =
  | { readonly claimed: true; readonly attachments: boolean }
  | { readonly claimed: false }

/** The classifier input facts (each one a LIVE source observation — never a
 *  reconstructed name-list guess). */
export interface CommandLineClassificationFacts {
  /** The genuine Host-origin claim of this exact line (§1C-4
   *  `hostOriginClaimOf`): `undefined` = no genuine Host command owns the
   *  name; `claimed:false` = Host owns the name but not this line. */
  readonly hostOriginClaim: CommandLineHostClaim | undefined
  /** Whether a LIVE TUI-owned Client command registration owns the name
   *  (the Client registry itself — a bare-line invocation shape). */
  readonly tuiCommand: boolean
  /** The extension contribution of a BARE line, when one is live. */
  readonly extensionCommand: boolean
  /** Whether this line is an agent-facing skill invocation: `/skill <name>`
   *  with arguments, or a live dynamic skill wrapper (`/<skill-name> ...`). */
  readonly skillInvocation: boolean
}

/**
 * Classify ONE parsed slash line (PR5 v2 §1C-5). Precedence:
 *
 *   1. genuine Host-origin name exists
 *        claimed line   -> host-command (the HOST descriptor's attachments)
 *        unclaimed line -> ordinary-submission (hostNameReserved: a
 *                          same-name Client registration never takes the
 *                          argued line of a genuine Host command)
 *   2. no genuine Host-origin name
 *        TUI Client registration (bare shape) -> client-command (tui)
 *        extension contribution (bare shape)  -> client-command (extension)
 *        skill invocation                     -> skill-invocation
 *        otherwise                            -> ordinary-submission
 *
 * `skillInvocation` must already encode the split semantics: the BARE
 * `/skill` picker is NOT a skill invocation (it classifies through
 * `tuiCommand`), while `/skill <name>` and dynamic wrappers are.
 */
export function classifyCommandLine(facts: CommandLineClassificationFacts): CommandLineClassification {
  const claim = facts.hostOriginClaim
  if (claim !== undefined) {
    return claim.claimed
      ? { kind: 'host-command', attachments: claim.attachments === true }
      : { kind: 'ordinary-submission', hostNameReserved: true }
  }
  if (facts.tuiCommand) return { kind: 'client-command', source: 'tui' }
  if (facts.extensionCommand) return { kind: 'client-command', source: 'extension' }
  if (facts.skillInvocation) return { kind: 'skill-invocation' }
  return { kind: 'ordinary-submission', hostNameReserved: false }
}

/**
 * The TUI-local classification the attachment gate uses: a TUI/core local
 * command or a live client command contribution is LOCAL (its line is a UI
 * control — attachments are refused), while a LIVE skill wrapper is
 * AGENT-FACING input (multimodal) even when a client contribution shares its
 * name: the wrapper route outranks the contribution everywhere.
 * @param name - the slash name.
 * @param isSkillWrapper - the live skill-wrapper test (absent = none).
 * @param isDynamicLocal - the live client-contribution test (absent = none).
 * @param hostResolvesName - whether the AUTHORITATIVE HOST CATALOG resolves
 *   the NAME (PR5 supplement: derived from `hostCatalogResolves`, NEVER from
 *   the effective line claim — the claim-set union also carries this
 *   Client's own TUI registrations, so a self-claim must not disqualify the
 *   TUI's own local commands). A Host-resolved name is never a client-local
 *   line: when the catalog claims the line the host's own
 *   `input.attachments` declaration decides, and when it does not (an argued
 *   line of an execute-kind command) the line is an ordinary submission —
 *   never a same-named client contribution's.
 */
export function isLocalCommandLine(
  name: string,
  isSkillWrapper: ((name: string) => boolean) | undefined,
  isDynamicLocal: ((name: string) => boolean) | undefined,
  hostResolvesName: boolean,
): boolean {
  // §D3 line authority (review round 2) + the PR5 supplement authority
  // correction: a HOST-RESOLVED name is never TUI-local — not when the
  // catalog CLAIMS the line (a Host command invocation) and not when it
  // resolves the name without claiming THIS line (an argued `/export foo`
  // of an execute-kind Host command is an ORDINARY submission, matching the
  // dispatch's commandPlaneOwnsLine order). Only a name the AUTHORITATIVE
  // host catalog does not resolve falls through to the Client-owned terms —
  // the discriminator is NAME authority (`hostCatalogResolves`), never the
  // effective line claim (a TUI built-in's own Client registration appears
  // in the claim-set union and must not read as Host territory).
  if (hostResolvesName) return false
  if (LOCAL_COMMANDS.has(name)) return true
  if (isSkillWrapper?.(name) === true) return false
  return isDynamicLocal?.(name) ?? false
}

/**
 * Whether one parsed line is the BARE slash token (DSH `matchEnter`'s `bare`:
 * no input follows the name — trailing whitespace is not input). It is the
 * whole difference between a command invocation and an ordinary submission
 * for the NAME-keyed client routes: a client command contribution claims the
 * bare token only, exactly like an execute-kind host command.
 * @param parsed - the parsed slash command.
 * @returns whether the line carries no input after the command name.
 */
export function isBareCommandLine(parsed: { name: string; rawInput?: string }): boolean {
  return (parsed.rawInput?.trim() ?? '') === ''
}

/**
 * The attachment gate's local-command classification for ONE parsed line —
 * the SINGLE classification the dispatch and its regression tests share, and
 * the DSH client namespace order applied to a LINE:
 * - a TUI/core local command is local;
 * - `/skill <name> ...` and a LIVE skill wrapper are agent-facing
 *   (multimodal) even when a client contribution shares the name;
 * - a name the HOST catalog RESOLVES is never local: when the catalog claims
 *   the line, the claiming descriptor's `input.attachments` declaration
 *   decides (`/goal <objective>` is claimed), and when it does not (an argued
 *   line of an execute-kind command, `/compact extra`) the line is an
 *   ordinary submission — never a command and never a same-named client
 *   contribution's;
 * - everything else follows the live client contribution of that name — for
 *   the BARE token only: a contribution claims `/name`, so an argued line
 *   (`/deploy explain`) is an ordinary multimodal submission that keeps its
 *   attachments.
 * @param parsed - the parsed slash command (undefined = plain prompt).
 * @param isSkillWrapper - the live skill-wrapper test (absent = none).
 * @param isDynamicLocal - the live client-contribution test (absent = none).
 * @param hostResolvesName - whether the AUTHORITATIVE HOST CATALOG resolves
 *   the name (`hostCatalogResolves` — PR5 supplement: never derived from the
 *   effective line claim, whose union carries the Client's own TUI
 *   registrations).
 * @returns whether the line is a local command line.
 */
export function commandIsLocalForAttachments(
  parsed: { name: string; rawInput?: string } | undefined,
  isSkillWrapper: ((name: string) => boolean) | undefined,
  isDynamicLocal: ((name: string) => boolean) | undefined,
  hostResolvesName: boolean,
): boolean {
  if (parsed === undefined) return false
  // `/skill <name> ...` is agent-facing (loadSkill owns it) even though the
  // bare `/skill` picker is a TUI-local command.
  if (parsed.name === 'skill' && (parsed.rawInput?.trim() ?? '') !== '') return false
  // The host catalog's NAME authority outranks a same-named client
  // contribution, exactly like the dispatch's namespace order; the
  // contribution term itself is asked for a BARE line alone (DSH `matchEnter`).
  return isLocalCommandLine(
    parsed.name,
    isSkillWrapper,
    isBareCommandLine(parsed) ? isDynamicLocal : undefined,
    hostResolvesName,
  )
}

/**
 * Normalize an explicit `/skill <name> <args>` invocation to the skill's
 * own slash line `/<name> <args>` (review finding 2). The harness's
 * explicit skill gesture scans for `/<skill-name>` — it would extract
 * `skill` from a raw `/skill grilling ...` line and never inject the
 * grilling body. The command handler already performs this conversion
 * (`loadSkill` builds `'/' + skill.name + ' ' + args`); the busy-Enter
 * steer path must use the SAME normalized line so the body injects and
 * any image placeholders ride along.
 * @param text - the submitted line.
 * @returns the normalized `/<name> <args>` line, or undefined when the
 *   line is not an explicit skill invocation (plain prompt, other
 *   commands, or the bare `/skill` picker).
 */
export function normalizeSkillInvocation(text: string): string | undefined {
  const parsed = parseCommand(text)
  if (parsed?.name !== 'skill') return undefined
  // Only the SEPARATOR whitespace is trimmed (the rawInput starts after
  // the command name): the argument text — INCLUDING its trailing
  // whitespace — travels verbatim (the skill-invocation contract).
  const raw = parsed.rawInput.trimStart()
  if (raw === '') return undefined
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+([\s\S]*))?$/.exec(raw)
  if (match === null) return undefined
  const name = match[1]!
  const args = match[2]
  return args === undefined || args.trim() === '' ? `/${name}` : `/${name} ${args.trimStart()}`
}

/**
 * The advertised-claim miss decision (pure, exported for the headless
 * suite): a slash input whose name was advertised by the completion list at
 * submit time but that the REAL session's catalog lacks is CONSUMED with an
 * explicit error — never sent to the model as a plain user message. An
 * unadvertised miss keeps the existing plain-input fallback (the user may
 * deliberately send slash text to the model).
 * @param execution - the settled `commands.execute` outcome.
 * @param wasAdvertised - whether the submission was an advertised command
 *   INVOCATION: the submit-time name claim AND the command plane's final
 *   ownership of the line (an argued line of an execute-kind command never
 *   reached the plane, so it is an ordinary submission).
 * @returns whether the miss must be consumed as an advertised miss.
 */
export function shouldConsumeAdvertisedMiss(
  execution: { readonly result: unknown } | undefined,
  wasAdvertised: boolean,
): boolean {
  return execution === undefined && wasAdvertised
}
/**
 * Whether a plain submitted draft is the quit word: exactly `exit` (trimmed,
 * lowercase). The runner intercepts this BEFORE any session creation or
 * submission (shell muscle memory); anything else — `exit!`, `Exit`, or a
 * draft with a recalled entry still in it — is an ordinary message.
 * @param text - the submitted draft.
 */
export function isPlainExitPrompt(text: string): boolean {
  return text.trim() === 'exit'
}

/** The backend whose live authority classifies one exit intent. */
export type ExitBackendKind = 'daemon'

/**
 * The exact current Session's authoritative activity for the exit decision:
 * `working` is proven work, `idle` a proven no-work state, and `unknown` any
 * state the live authority cannot prove (a missing Remote `running` bit or a
 * rolled Connection/binding). Unknown never degrades to idle.
 */
export type ExitSessionActivity = 'working' | 'idle' | 'unknown'

/** The user entry that raised one exit intent (provenance only — never a
 *  relaxation of the safety classification). */
export type ExitIntentEntry = 'slash' | 'plain' | 'keyboard'

/**
 * The one classified outcome of an exit intent. `client-detach` leaves the
 * daemon Client while the Host keeps running; the `show-*-choice` outcomes
 * need one Client-local choice before anything is committed.
 */
export type ExitIntentDecision =
  | 'client-detach'
  | 'show-daemon-choice'
  | 'show-unknown-choice'

/** The frozen classifier input (no host/renderer object ever enters here). */
export interface ExitIntentInput {
  readonly currentBackend: ExitBackendKind
  /** `none` only when no Session exists AND no submission admission is open. */
  readonly sessionPresence: 'none' | 'live'
  readonly activity: ExitSessionActivity
  readonly entry: ExitIntentEntry
}

/**
 * Classify one exit intent against the live authority facts. An unknown
 * activity is NEVER treated as idle (a daemon Client must not detach as if
 * nothing were running).
 * @param input - the captured backend/presence/activity/entry facts.
 * @returns the single decision the exit-intent coordinator executes.
 */
export function classifyExitIntent(input: ExitIntentInput): ExitIntentDecision {
  // A sessionless surface cannot be "working". A caller that reports any other
  // activity with no live Session is internally inconsistent: fail safe.
  if (input.sessionPresence === 'none') {
    if (input.activity !== 'idle') return 'show-unknown-choice'
    return 'client-detach'
  }
  if (input.activity === 'unknown') return 'show-unknown-choice'
  if (input.activity === 'working') return 'show-daemon-choice'
  return 'client-detach'
}

/**
 * The TUI-local commands whose OWN handler performs no persistent Host write
 * (they read/browse/stage locally, open a read-only panel, or are the reload
 * command itself). Their execution never holds the accepted-command reload
 * lifetime — a `/reload` catalog/settings refresh or `/exit` must not block a
 * manual Client reload.
 *
 * Every OTHER local command is treated as a potential persisted writer
 * (fail-safe): its accepted execution — including the asynchronous preparation
 * that precedes a configuration write — keeps the Client reload gate closed
 * until the handler settles. A new write-capable local command is therefore
 * protected by default instead of requiring an addition to this set.
 */
export const READ_ONLY_LOCAL_COMMANDS: ReadonlySet<string> = new Set([
  // The manual Client reload itself: it must never refuse itself.
  'reload-client',
  // The catalog/settings REFRESH only reads.
  'reload',
  // Exit orchestration and read-only chrome/panels.
  'exit', 'quit', 'keybindings',
  // Local clipboard / attachment intake / artifact output / transcript views.
  'copy', 'attach', 'image', 'export', 'transcript', 'deliverables', 'view-image',
  // Read-only pickers and the task center.
  'sessions', 'resume', 'search', 'tasks',
  // Opening the Worktree overlay itself performs no Host write; explicit
  // panel actions own their writes.
  'worktree',
])

/**
 * Whether one TUI-local command may perform a persistent Host write during its
 * own handler execution. Fail-safe: anything not explicitly read-only is
 * treated as a possible writer.
 * @param name - the local command name (bare token).
 */
export function localCommandMayWrite(name: string): boolean {
  return !READ_ONLY_LOCAL_COMMANDS.has(name)
}
