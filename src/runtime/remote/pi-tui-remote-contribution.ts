/**
 * The ONE private Remote contribution of the `@xmoon76/dsh-pi-tui` package.
 *
 * The rc.2 Typert registries key a contribution by PACKAGE IDENTITY — the Host
 * registry by `package#face`, the Client registry by the package alone — and
 * admit exactly one per key. Every private invocation this package owns must
 * therefore live in this single list: a second `TypertContribution` for the
 * same package fails at mount with
 *
 * ```text
 * typert: package face "@xmoon76/dsh-pi-tui#host" is already registered
 * typert: Remote package "@xmoon76/dsh-pi-tui" is already registered
 * ```
 *
 * (measured on the installed `@deepseek-ai/dsh-typert-registry@0.2.0-rc.2`;
 * see the R0 evidence in the Remote terminal-progress PR).
 *
 * Each feature still owns its OWN contract module (one source of truth for its
 * namespace/method/codecs); this module only composes their descriptor lists,
 * so a drift between the descriptors the Host registers and the Client mounts
 * remains impossible by construction.
 *
 * The features here are file references, terminal progress, the official
 * Web frontend availability toggle, Host one-shot Shell/completion, Skills,
 * the provider-native authorization + stored-credential-record bridges, the
 * exact-Session policy (approval/sandbox) bridge, and the sessionless
 * default-model save bridge.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-remote-contribution
 */

import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  PI_TUI_FILE_REFERENCES_LIST,
  PI_TUI_FILE_REFERENCES_LIST_WORKSPACE,
} from './pi-tui-file-reference-contract.ts'
import {
  PI_TUI_HOST_USER_SHELL_COMPLETE,
  PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE,
  PI_TUI_HOST_USER_SHELL_RUN,
} from './pi-tui-host-user-shell-contract.ts'
import { PI_TUI_TERMINAL_PROGRESS_WATCH } from './pi-tui-terminal-progress-contract.ts'
import {
  PI_TUI_WEB_ACCESS_GET_AUTHENTICATED_URL,
  PI_TUI_WEB_ACCESS_GET_STATUS,
  PI_TUI_WEB_ACCESS_SET_ENABLED,
} from './pi-tui-web-access-contract.ts'
import {
  PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL,
  PI_TUI_REMOTE_ACCESS_GET_STATUS,
} from './pi-tui-remote-access-contract.ts'
import {
  PI_TUI_ACP_ACCESS_GET_STATUS,
  PI_TUI_ACP_ACCESS_SET_ENABLED,
} from './pi-tui-acp-access-contract.ts'
import {
  PI_TUI_SKILLS_STANDING,
  PI_TUI_SKILLS_WATCH_INVALIDATIONS,
} from './pi-tui-skills-contract.ts'
import {
  PI_TUI_AUTHORIZATION_CANCEL,
  PI_TUI_AUTHORIZATION_LIST,
  PI_TUI_AUTHORIZATION_RESPOND,
  PI_TUI_AUTHORIZATION_RUN,
} from './pi-tui-authorization-contract.ts'
import {
  PI_TUI_CREDENTIAL_RECORDS_DELETE,
  PI_TUI_CREDENTIAL_RECORDS_LIST,
} from './pi-tui-credential-records-contract.ts'
import {
  PI_TUI_SESSION_POLICY_READ,
  PI_TUI_SESSION_POLICY_SET_APPROVAL,
} from './pi-tui-session-policy-contract.ts'
import { PI_TUI_DEFAULT_MODEL_SAVE_SELECTION } from './pi-tui-default-model-contract.ts'
import {
  PI_TUI_PROMPT_PRESENCE_SYNC_REMOTE_VIEW,
  PI_TUI_PROMPT_PRESENCE_SYNC_VIEW,
} from './pi-tui-prompt-presence-contract.ts'
import {
  PI_TUI_COMPANION_DRAFT_ACK,
  PI_TUI_COMPANION_DRAFT_ACK_REMOTE,
  PI_TUI_COMPANION_DRAFT_INSERT_QUOTE,
  PI_TUI_COMPANION_DRAFT_WATCH,
  PI_TUI_COMPANION_DRAFT_WATCH_REMOTE,
} from './pi-tui-companion-draft-contract.ts'
import {
  PI_TUI_HISTORY_SEARCH,
  PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL,
  PI_TUI_HISTORY_SEARCH_READ_TEXT,
  PI_TUI_HISTORY_SEARCH_SESSION_RECALL,
} from './pi-tui-history-search-contract.ts'
import {
  PI_TUI_NATIVE_HOLD_MCP,
  PI_TUI_NATIVE_HOLD_SYSTEM_PROMPT,
} from './pi-tui-native-contributions-contract.ts'
import {
  PI_TUI_SESSION_ALLOCATION_ALLOCATE,
  PI_TUI_SESSION_ALLOCATION_ALLOCATE_REMOTE,
  PI_TUI_SESSION_ALLOCATION_RESERVE,
  PI_TUI_SESSION_ALLOCATION_RESERVE_REMOTE,
  PI_TUI_SESSION_ALLOCATION_SYNC,
  PI_TUI_SESSION_ALLOCATION_SYNC_REMOTE,
} from './pi-tui-session-allocation-contract.ts'
import { PI_TUI_REMOTE_CLIENT_OPEN } from './pi-tui-remote-client-contract.ts'
import {
  PI_TUI_COMPANION_PANEL_ATTACH_COMPANION,
  PI_TUI_COMPANION_PANEL_CLOSE_CHANNEL,
  PI_TUI_COMPANION_PANEL_OPEN_CHANNEL,
  PI_TUI_COMPANION_PANEL_PUBLISH_FRAME,
  PI_TUI_COMPANION_PANEL_SEND_INPUT,
  PI_TUI_COMPANION_PANEL_WATCH_EVENTS,
} from './pi-tui-companion-panel-contract.ts'

/** The npm package that owns every private Remote invocation here. A test
 *  guards that it equals each contract module's own package constant. */
export const PI_TUI_REMOTE_PACKAGE = '@xmoon76/dsh-pi-tui'

/** The explicit Host contribution registered once with `ctx.typert.register`. */
export const PI_TUI_HOST_CONTRIBUTION: TypertContribution = {
  package: PI_TUI_REMOTE_PACKAGE,
  face: 'host',
  schemas: [],
  model: { services: [], events: [], objects: [] },
  invocations: [
    PI_TUI_FILE_REFERENCES_LIST,
    PI_TUI_FILE_REFERENCES_LIST_WORKSPACE,
    PI_TUI_HOST_USER_SHELL_RUN,
    PI_TUI_HOST_USER_SHELL_COMPLETE,
    PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE,
    PI_TUI_TERMINAL_PROGRESS_WATCH,
    PI_TUI_WEB_ACCESS_GET_STATUS,
    PI_TUI_WEB_ACCESS_SET_ENABLED,
    PI_TUI_WEB_ACCESS_GET_AUTHENTICATED_URL,
    PI_TUI_REMOTE_ACCESS_GET_STATUS,
    PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL,
    PI_TUI_ACP_ACCESS_GET_STATUS,
    PI_TUI_ACP_ACCESS_SET_ENABLED,
    PI_TUI_SKILLS_STANDING,
    PI_TUI_SKILLS_WATCH_INVALIDATIONS,
    PI_TUI_AUTHORIZATION_LIST,
    PI_TUI_AUTHORIZATION_RUN,
    PI_TUI_AUTHORIZATION_RESPOND,
    PI_TUI_AUTHORIZATION_CANCEL,
    PI_TUI_CREDENTIAL_RECORDS_LIST,
    PI_TUI_CREDENTIAL_RECORDS_DELETE,
    PI_TUI_SESSION_POLICY_READ,
    PI_TUI_SESSION_POLICY_SET_APPROVAL,
    PI_TUI_DEFAULT_MODEL_SAVE_SELECTION,
    PI_TUI_PROMPT_PRESENCE_SYNC_VIEW,
    PI_TUI_COMPANION_DRAFT_WATCH,
    PI_TUI_COMPANION_DRAFT_ACK,
    PI_TUI_COMPANION_DRAFT_INSERT_QUOTE,
    PI_TUI_HISTORY_SEARCH,
    PI_TUI_HISTORY_SEARCH_READ_TEXT,
    PI_TUI_HISTORY_SEARCH_SESSION_RECALL,
    PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL,
    PI_TUI_NATIVE_HOLD_SYSTEM_PROMPT,
    PI_TUI_NATIVE_HOLD_MCP,
    PI_TUI_SESSION_ALLOCATION_ALLOCATE,
    PI_TUI_SESSION_ALLOCATION_RESERVE,
    PI_TUI_SESSION_ALLOCATION_SYNC,
    PI_TUI_COMPANION_PANEL_OPEN_CHANNEL,
    PI_TUI_COMPANION_PANEL_PUBLISH_FRAME,
    PI_TUI_COMPANION_PANEL_CLOSE_CHANNEL,
    PI_TUI_COMPANION_PANEL_ATTACH_COMPANION,
    PI_TUI_COMPANION_PANEL_SEND_INPUT,
    PI_TUI_COMPANION_PANEL_WATCH_EVENTS,
    PI_TUI_REMOTE_CLIENT_OPEN,
    PI_TUI_SESSION_ALLOCATION_ALLOCATE_REMOTE,
    PI_TUI_SESSION_ALLOCATION_RESERVE_REMOTE,
    PI_TUI_SESSION_ALLOCATION_SYNC_REMOTE,
    PI_TUI_PROMPT_PRESENCE_SYNC_REMOTE_VIEW,
    PI_TUI_COMPANION_DRAFT_WATCH_REMOTE,
    PI_TUI_COMPANION_DRAFT_ACK_REMOTE,
  ],
}

/** The explicit Client contribution mounted once with `ctx.remote.$mount`. */
export const PI_TUI_CLIENT_CONTRIBUTION: TypertRemoteContribution = {
  package: PI_TUI_REMOTE_PACKAGE,
  descriptors: [
    PI_TUI_FILE_REFERENCES_LIST,
    PI_TUI_FILE_REFERENCES_LIST_WORKSPACE,
    PI_TUI_HOST_USER_SHELL_RUN,
    PI_TUI_HOST_USER_SHELL_COMPLETE,
    PI_TUI_HOST_USER_SHELL_COMPLETE_WORKSPACE,
    PI_TUI_TERMINAL_PROGRESS_WATCH,
    PI_TUI_WEB_ACCESS_GET_STATUS,
    PI_TUI_WEB_ACCESS_SET_ENABLED,
    PI_TUI_WEB_ACCESS_GET_AUTHENTICATED_URL,
    PI_TUI_REMOTE_ACCESS_GET_STATUS,
    PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL,
    PI_TUI_ACP_ACCESS_GET_STATUS,
    PI_TUI_ACP_ACCESS_SET_ENABLED,
    PI_TUI_SKILLS_STANDING,
    PI_TUI_SKILLS_WATCH_INVALIDATIONS,
    PI_TUI_AUTHORIZATION_LIST,
    PI_TUI_AUTHORIZATION_RUN,
    PI_TUI_AUTHORIZATION_RESPOND,
    PI_TUI_AUTHORIZATION_CANCEL,
    PI_TUI_CREDENTIAL_RECORDS_LIST,
    PI_TUI_CREDENTIAL_RECORDS_DELETE,
    PI_TUI_SESSION_POLICY_READ,
    PI_TUI_SESSION_POLICY_SET_APPROVAL,
    PI_TUI_DEFAULT_MODEL_SAVE_SELECTION,
    PI_TUI_PROMPT_PRESENCE_SYNC_VIEW,
    PI_TUI_COMPANION_DRAFT_WATCH,
    PI_TUI_COMPANION_DRAFT_ACK,
    PI_TUI_COMPANION_DRAFT_INSERT_QUOTE,
    PI_TUI_HISTORY_SEARCH,
    PI_TUI_HISTORY_SEARCH_READ_TEXT,
    PI_TUI_HISTORY_SEARCH_SESSION_RECALL,
    PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL,
    PI_TUI_NATIVE_HOLD_SYSTEM_PROMPT,
    PI_TUI_NATIVE_HOLD_MCP,
    PI_TUI_SESSION_ALLOCATION_ALLOCATE,
    PI_TUI_SESSION_ALLOCATION_RESERVE,
    PI_TUI_SESSION_ALLOCATION_SYNC,
    PI_TUI_COMPANION_PANEL_OPEN_CHANNEL,
    PI_TUI_COMPANION_PANEL_PUBLISH_FRAME,
    PI_TUI_COMPANION_PANEL_CLOSE_CHANNEL,
    PI_TUI_COMPANION_PANEL_ATTACH_COMPANION,
    PI_TUI_COMPANION_PANEL_SEND_INPUT,
    PI_TUI_COMPANION_PANEL_WATCH_EVENTS,
    PI_TUI_REMOTE_CLIENT_OPEN,
    PI_TUI_SESSION_ALLOCATION_ALLOCATE_REMOTE,
    PI_TUI_SESSION_ALLOCATION_RESERVE_REMOTE,
    PI_TUI_SESSION_ALLOCATION_SYNC_REMOTE,
    PI_TUI_PROMPT_PRESENCE_SYNC_REMOTE_VIEW,
    PI_TUI_COMPANION_DRAFT_WATCH_REMOTE,
    PI_TUI_COMPANION_DRAFT_ACK_REMOTE,
  ],
}
