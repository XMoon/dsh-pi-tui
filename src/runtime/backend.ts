/**
 * The backend vocabulary (M1.1) + assembly (M1.2): the TUI consumes Host
 * domains through semantic ports, and a backend is the assembly of the
 * ports serving one transport. `direct` is the current production backend
 * (in-process, full Host access); `remote` / `wire-local` adapters join in
 * later milestones (M2/M3) behind the SAME port interfaces — never a second
 * feature semantics.
 *
 * Full contract: docs/architecture/host-client.md + docs/architecture/host-client.md.
 * @module @xmoon76/dsh-pi-tui/runtime/backend
 */

import type { SubagentPort } from './subagent-port.ts'
import type { SessionReader } from './session-reader-port.ts'
import type { PendingInputReader } from './pending-input-reader-port.ts'
import type { SessionWriter } from './session-writer-port.ts'
import type { SelectedSessionTitlePort } from './selected-session-title-port.ts'
import type { SessionLifecycle } from './session-lifecycle-port.ts'
import type { InteractionPort } from './interaction-port.ts'
import type { Catalog } from './catalog-port.ts'
import type { ConfigPort } from './config-port.ts'
import type { HostFilePort } from './host-file-port.ts'
import type { SessionArchivePort } from './session-archive-port.ts'
import type { SessionMarkdownPort } from './session-markdown-port.ts'
import type { HostCommandPort } from './host-command-port.ts'
import type { PluginManagerPort } from './plugin-manager-port.ts'
import type { JobObservationPort } from './job-observation-port.ts'
import type { HostUserShellPort } from './host-user-shell-port.ts'
import type { HostShellCompletionPort } from './host-shell-completion-port.ts'
import type { DeliveredFileReadPort } from './deliverables-port.ts'
import type { WebAccessPort } from './web-access-port.ts'
import type { RemoteAccessPort } from './remote-access-port.ts'
import type { AcpAccessPort } from './acp-access-port.ts'
import type { SessionWorkspaceFactsPort } from './session-workspace-facts-port.ts'
import type { SessionArchiveMutationPort } from './session-archive-mutation-port.ts'
import type { SchedulePort } from './schedule-port.ts'
import type { SessionAutoResumePort } from './session-auto-resume-port.ts'
import type { HostDirectoryBrowsePort } from './host-directory-browse-port.ts'
import type { SessionPolicyPort } from './session-policy-port.ts'
import type { TeamModePort } from './team-mode-port.ts'
import type { TeamBoardReadPort } from './team-board-read-port.ts'
import type { McpServerPort } from './mcp-server-port.ts'
import type { CuaAccessPort } from './cua-access-port.ts'
import type { TerminalPort } from './terminal-port.ts'
import type { SidechatPort } from './sidechat-port.ts'
import type { WorktreePort } from './worktree-port.ts'
import type { TimelinePort } from './timeline/port.ts'

/** The sole supported production transport backend. */
export type BackendKind = 'remote'

/** The semantic surface a backend serves: one narrow port per domain. */
export interface Backend {
  readonly kind: BackendKind
  /** The subagent domain port (M1.2; more ports join in later cuts). */
  readonly subagent: SubagentPort
  /** The session READ domain port (M1.3). */
  readonly sessionReader: SessionReader
  /** The semantic pending-input projection (D2.1). */
  readonly pendingInputReader: PendingInputReader
  /** The session WRITE domain port (D2.1 contract convergence). */
  readonly sessionWriter: SessionWriter
  /** SB-4B: the narrow selected-Session title capability. */
  readonly selectedSessionTitle?: SelectedSessionTitlePort
  /** The session LIFECYCLE domain port (D2.1 semantic open). */
  readonly sessionLifecycle: SessionLifecycle
  /** The interaction domain port (M1.6). */
  readonly interaction: InteractionPort
  /** The catalog domain port (M1.8): models/providers, presets, skills. */
  readonly catalog: Catalog
  /** The config domain port (M1.9): settings, provider profiles,
   * credentials, authorization, permissions, preset default. */
  readonly config: ConfigPort
  /** The Host-file domain port (M1.10): `@`-reference discovery and
   * canonicalization against the Host filesystem. */
  readonly hostFile: HostFilePort
  /** The session ARCHIVE domain port (Pre-Stage-D): one complete
   * Session-tree archive stream per root Session. */
  readonly sessionArchive: SessionArchivePort
  /** The Session MARKDOWN domain port (S5-PR3): the official complete
   * committed Session transcript read by id, never the Client transcript
   * projection. */
  readonly sessionMarkdown: SessionMarkdownPort
  /** The Host command execution domain port (D2.1). */
  readonly hostCommand: HostCommandPort
  /** The Plugin Manager domain port (P1-A): bundles, plugins, installs. */
  readonly pluginManager: PluginManagerPort
  /** The selected-Job observation domain port (P1-B): one non-consuming
   * observation stream for the Job the user opened. */
  readonly jobObservation: JobObservationPort
  /** The shared Host user-shell execution authority: Direct runs in-process;
   * Remote uses the authenticated one-shot Host stream. */
  readonly hostUserShell: HostUserShellPort
  /** Read-only command/variable/git/path completion facts from the selected Host. */
  readonly hostShellCompletion: HostShellCompletionPort
  /** The delivered-file READ port (Delivered files PR2): bounded Host
   * `stat`/`read` for one declared file, under the Session-derived workspace
   * scope. Direct reads the official Host service in-process; Remote calls the
   * official generated `workspaceFiles` namespace. */
  readonly deliveredFileRead: DeliveredFileReadPort
  /** The Split-Client Web frontend control port (M5-W PR-C): the explicit
   *  `/web` surface over the Host's private `piTuiWebAccess` service. Direct
   *  serves the truthful-unavailable adapter. */
  readonly webAccess: WebAccessPort
  /** The optional remote-access network status/login-link port (PR-1A). */
  readonly remoteAccess?: RemoteAccessPort
  /** The Split-Client local ACP listener control port (PO-1B): the explicit
   *  Settings row over the Host's private `piTuiAcpAccess` service. Direct
   *  serves the truthful-unavailable adapter. */
  readonly acpAccess: AcpAccessPort
  /** The UI-neutral read-authority port (M5-U-A): Session activity facts over
   *  the caller's authorized roster plus the ONE official Workspace stream.
   *  Read-only; it owns no writer, store or cross-session cache. */
  readonly sessionWorkspaceFacts: SessionWorkspaceFactsPort
  /** SB-3: the official Workspace archive/unarchive mutation. A backend that
   *  cannot prove the mutation contract omits it (the archive action then
   *  stays unavailable); production Direct and Remote both serve it. */
  readonly sessionArchiveMutation?: SessionArchiveMutationPort
  /** The Host Schedule management port (S5-PR4): the official Host task
   *  domain with its CAS writes and delivery receipts. Direct forwards to the
   *  in-process service, Remote to the authenticated generated namespace; the
   *  Host stays the only task store and the only timer. */
  readonly schedule: SchedulePort
  /** The optional Host Session auto-resume port: generation-fenced whole-view
   *  watch state or the truthful unavailable state. */
  readonly sessionAutoResume: SessionAutoResumePort
  /** The Host directory-browse READ port (Session Workspace PR1): one official
   *  `directoryPicker/list` level over the SAME Host the other ports reach.
   *  Read-only; it never registers a Workspace or creates a Session. */
  readonly hostDirectoryBrowse: HostDirectoryBrowsePort
  /** The exact-Session policy port (M6-1 F8): the independent
   *  approval/sandbox facts of one live Session and the single official
   *  approval-policy write. Both backends serve the SAME contract. */
  readonly sessionPolicy: SessionPolicyPort
  /** The exact-Root Agent Team mode port (FR1): the official saved selection,
   *  its model-request history and the single official Team mode write. Both
   *  backends serve the SAME contract; no client-side Team truth exists. */
  readonly teamMode: TeamModePort
  /** The exact-Root READ-ONLY Agent Team board port (FR2): the official
   *  `agentTeam` projection's shared task board. No Team write is reachable
   *  through this port; `/model` keeps the only Team write (`teamMode`). */
  readonly teamBoard: TeamBoardReadPort
  /** The MCP server management port (FR3): the ONE official Host manager's
   *  roster/probe/restart. The Host stays the only fleet and status authority;
   *  the configuration-source keys ride `config.mcpServerSources`. */
  readonly mcpServers: McpServerPort
  /** The official Computer Use provider's permission/application access port
   *  (PR-5/MAC-09 v2). Direct resolves the live Host `cuaAccess` service;
   *  Remote consumes the official generated namespace. Absence is a definite
   *  unavailable, never a fabricated denied or Ready state. */
  readonly cuaAccess: CuaAccessPort
  /** The shared Host terminal controller port: Session-owned terminal
   *  roster, lifecycle and input control over the official generated
   *  `terminal` namespace. */
  readonly terminal: TerminalPort
  /** The optional Host side-conversation port: fork, unused archive and the
   *  parent Session's used-Side projection over the generated `sidechat`
   *  namespace. */
  readonly sidechat: SidechatPort
  /** The optional Host Worktree UI port: Session worktree state, request,
   *  recovery and archive cleanup over the generated `worktreeUi` namespace. */
  readonly worktree?: WorktreePort
  /** The optional native Timeline port over the official session projection. */
  readonly timeline?: TimelinePort
}
