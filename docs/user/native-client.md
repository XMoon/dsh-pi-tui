# Native Client public entry

`@xmoon76/dsh-pi-tui/native-client` is the typed, headless ESM entry for a
same-user local process that attaches to an already-running PiTUI daemon Host,
or to a Remote PiTUI Host through a canonical HTTP(S) base URL. It is supported
on Node.js `^24.22.3 || >=26.13.1`, Linux, macOS and Windows x64 (ordinary
local fixed-NTFS profiles) with an installed DSH runtime inside the package's
declared [DSH compatibility window](./dsh-compatibility.md#semver-window-matching);
Local uses the existing `local/3` Host/Client contract. It does not change the
package-wide DSH floor or the TUI/ACP support matrix.

The entry imports inertly. It does not start a TUI, PTY, Web frontend, ACP
listener or Host, and it does not expose a Context, Store, Remote, Cookie,
registry path or filesystem credential.

## Attach and identity

```ts
import { attachNativeClient, NATIVE_CLIENT_API_VERSION } from '@xmoon76/dsh-pi-tui/native-client'

const client = await attachNativeClient({
  dshAnchor: '/absolute/path/to/node_modules/@deepseek-ai/dsh/package.json',
  profile: 'pi-tui',
  expectedScopeId: persistedScopeId,
  expectedInstanceId: persistedInstanceId,
  signal,
  onQuestion: async request => ({ answers: [{ id: request.questions[0].id, selected: ['Proceed'] }] }),
  onApproval: async () => 'allowed-once',
})
```

`NATIVE_CLIENT_API_VERSION` is `2`; it is independent of the Host wire version.
Native API version 2 follows the official Host file-location contract:
`readFile`/`listFiles` take an absolute Host `path` and optional `hostId`
(omitted means local), and a relative `readFile` path requires an explicit
absolute `baseFile`. This is incompatible with Native API version 1 file
inputs, so consumers must explicitly adapt and check the version.

Within an established Native API version, releases preserve the public
methods, option semantics, DTO/result meanings and ownership/currentness
guarantees available at that baseline and in subsequent compatible additions.
Additive methods or options may be unavailable in older releases of the same
API version; consumers must use the actual public API and its documented
capability or unsupported results, not infer a new option's semantics from a
method name alone. An incompatible change to an established public contract
requires a new Native API version and explicit consumer adaptation. The
installed SDK owns its supported DSH runtime and Host wire compatibility;
those may evolve without a Native API version change when the public contract
remains compatible. A callable method or successful attach does not guarantee
that a particular Host, target or operation is available.

The DSH anchor must be the real installed `@deepseek-ai/dsh/package.json` for
the qualified runtime. The package root is derived from the installed Native
entry, not accepted from the caller. A missing Host, wrong scope/instance,
unsupported platform/runtime or pre-aborted signal fails before authentication.
One Node realm may have one pending or established Native Client; a second
attach fails with `NATIVE_CLIENT_REALM_BUSY`.

The returned identity contains the scope, instance, Host PID, real kernel birth
discriminator, protocol and DSH/PiTUI build facts. On Windows, the kernel
identity has platform `win32`, PID, owner SID and decimal-string creation
FILETIME (`creationFiletime`). `status()` and
`subscribeStatus()` expose the carrier transport, the current generation id,
`sessionAccess`, the number of pending interaction deliveries and the identity;
they never return the Host home, origin, token, registry or credentials.
`sessionAccess` is `current` only while this root's first authenticated
Connection generation is still the current one, `expired` after a loss or
replacement, and `closed` after close. A closed Client answers `status()` with
a `closed` failure until its Client-owned cleanup has settled successfully;
only that settlement reports `transport: 'closed'`, zero pending interactions
and no generation, and a fresh `subscribeStatus()` after close reports it once
as an inert observation.

## Remote Hosts

```ts
import {
  attachRemoteNativeClient,
  loginNativeRemote,
  logoutNativeRemote,
} from '@xmoon76/dsh-pi-tui/native-client'

const baseUrl = 'https://host.example/ui/'
const login = await loginNativeRemote({ dshAnchor, profile: 'pi-tui', baseUrl })
const client = await attachRemoteNativeClient({
  dshAnchor,
  profile: 'pi-tui',
  baseUrl,
  expectedScopeId: login.identity.scopeId,
  expectedInstanceId: login.identity.instanceId,
  signal,
})
const removed = await logoutNativeRemote({ dshAnchor, profile: 'pi-tui', baseUrl })
```

The Remote additions are additive under Native API version `2`:
`NativeRemoteHostIdentity` contains `kind: 'remote'`, the authenticated
`scopeId`, `instanceId`, protocol, DSH/PiTUI build facts and `hostPlatform`
(never an advertised URL, Cookie, Host PID, local kernel identity or local
path). `NativeRemoteAttachOptions` adds only `baseUrl`; its status and
subscribeStatus carry the Remote identity under the same result/currentness
shape as Local. Explicit login and attach validate the installed
runtime/profile; logout validates only the anchor, profile name and base
URL/cache location. Login returns the projected identity and no Session graph
or TUI; logout is local-cache-only (no network, Host contact, Context or TUI)
and idempotently returns `removed` or `absent`.

Explicit login is the only path that prompts: it reads the login link or token
from the hidden TTY prompt, exchanges it through the target base URL, verifies
the strict schema-2 Host identity and only reports `persisted` when the
credential store's revision-conditional commit actually saved the new entry.
A fresh valid cache returns `already-authenticated` unless `relogin` is
requested; a concurrent cache update is never overwritten and reports
`REMOTE_LOGIN_NOT_PERSISTED`; a cancellation after a successful known commit
never erases that persisted receipt, and cancellation before or during the
prompt reports `REMOTE_LOGIN_CANCELLED`. Login links, tokens and cookies never
appear in arguments, configuration, environment, public output or status.

Attach is cache-only and never prompts, exchanges or falls back to Local. It
requires a strict schema-2 authenticated Host identity (`?schema=2`); a valid
older schema-1 Host is `REMOTE_NATIVE_UNSUPPORTED`, malformed or
version-mismatched identity is `HOST_PROTOCOL_INCOMPATIBLE`, missing/expired
cached credentials are `REMOTE_CREDENTIAL_MISSING`/`REMOTE_CREDENTIAL_EXPIRED`,
HTTP 401/403 is `HOST_AUTH_FAILED`, a different expected scope or instance is
`HOST_IDENTITY_MISMATCH`, and network failure is `HOST_UNRESPONSIVE`. The
authenticated identity is pinned for the root and re-checked on every
reconnect; a changed schema, scope or instance fails closed without business
dispatch.

A Remote root publishes business only after both the official raw Connection
generation and an independent schema-2 identity audit admit the exact same
generation. While only the raw generation exists the carrier reports
`connecting` with no generation id; a current audit failure is fatal
(`NATIVE_CLIENT_FATAL`) and remains fatal after cleanup. Stale audits never
publish or report fatal. The root's first continuous authenticated generation
governs `sessionAccess` and retained Session handles: raw generation loss or
replacement terminally stales existing handles, releasing the original
retained reference exactly once, while an accepted prompt already returned
keeps its original request id. Independent root reads and a fresh attach may
use a later authenticated same-identity generation. Closing is idempotent and
joins the same cleanup; cancellation and fatal cleanup never revive a stale
handle or replay a business mutation.

The live Remote root renews its own cached credential in the background under
the same existing credential-store lock and revision CAS after Domain and
audited readiness, advancing memory only for the current generation and owning
revision; it never resurrects a deleted entry or overwrites another update.
The exact `api/session/wait` POST on a Remote Native root uses a direct
HTTP(S) request without a global timeout, preserving one request, the official
long-wait result/output bounds, cancellation of the wait (not the Host Turn)
and the official timeout reason through reverse-proxy prefixes and verified
TLS. Remote callback and live-query final application results are dispatched
only after the exact current admitted generation and active event stream are
proven; stale, replaced or closed-root proofs are denied before dispatch and
never retried.

Remote Workspace and Session path arguments follow the authenticated Host
platform rather than the Client OS: Workspace creation uses fully-qualified
Host path semantics and Session `cwd` uses that platform's absolute path rule
(distinct from the Workspace root guard), preserving the literal Host path
without a Client `resolve`, `stat` or `cwd` fallback. Actual Windows
cross-OS qualification remains a separate follow-up; do not infer it from
POSIX Remote tests.

## Owned Session handles

```ts
const opened = await client.openSession(sessionId)
if (opened.kind !== 'ok') throw new Error('Session open failed')
const session = opened.value
const current = session.snapshot()
const page = await session.history({ maxMessages: 20 })
const skills = await session.skills()
const changes: string[] = []
let unsubscribe = () => {}
unsubscribe = session.subscribe(result => {
  if (result.kind !== 'ok') {
    unsubscribe()
    return
  }
  switch (result.value.window.change.kind) {
    case 'baseline':
      changes.push(`baseline ${String(result.value.window.entries.length)}`)
      break
    case 'state':
      changes.push(`state ${result.value.snapshot.projections.state}`)
      break
    case 'append':
      changes.push(`append ${String(result.value.window.change.entries.length)}`)
      break
    case 'settle-assistant':
      changes.push(`settle ${result.value.window.change.attemptId}`)
      break
  }
})
let observedRequestId: string | undefined
const accepted = await session.prompt({
  content: [
    { type: 'text', text: 'Inspect this image' },
    { type: 'image', mediaType: 'image/png', bytes: pngBytes },
  ],
  mode: 'queue',
  signal,
  onRequestId: requestId => {
    // The official id is visible before dispatch; this is not an acceptance ACK.
    observedRequestId = requestId
  },
})
if (accepted.kind !== 'accepted') throw new Error(accepted.message)
if (accepted.requestId !== observedRequestId) throw new Error('the official request id changed')
// A Host command that declares `input.attachments: true` receives these in
// the submitted order; an unmatched line returns `not-matched` instead.
const command = await session.command({
  line: '/host-command inspect',
  attachments: [
    { type: 'image', mediaType: 'image/png', bytes: pngBytes },
    { type: 'file', name: 'report.bin', bytes: new Uint8Array([1, 2, 3]) },
  ],
  signal,
})
switch (command.kind) {
  case 'completed':
    if (command.result.kind === 'error') throw new Error(command.result.text)
    break
  case 'not-matched':
    throw new Error('the Host did not match the command')
  default:
    throw new Error(`${command.kind}: ${command.code}`)
}
await session.close()
await client.close()
```

Every `openSession` call owns an independent retained reference. Closing one
handle never closes another handle for the same Session and never cancels or
stops the Host. `close()` is idempotent and returns the same settlement; a
failed Client-owned cleanup keeps the realm reservation occupied rather than
allowing a second composition over a partially disposed resolver.

## Scoped contributions

`openSession(sessionId, options?)` can additionally request two explicit
contributions for the exact live Agent:

```ts
const opened = await client.openSession(sessionId, {
  systemPromptAppend: 'literal text assembled into the ordinary system prompt',
  mcpServers: [
    { name: 'local-tools', command: '/absolute/host/command', args: ['--stdio'], env: [] },
    { name: 'remote-tools', type: 'http', url: 'http://127.0.0.1:9000/mcp', headers: [] },
  ],
})
if (opened.kind !== 'ok') switch (opened.kind) {
  case 'unsupported': /* an older Host has no contribution route */ break
  case 'unavailable': /* a real Host refusal code */ break
  case 'unknown': /* dispatched; the outcome could not be proven */ break
}
```

An undefined or empty string/array requests nothing. The append is one literal
ordinary SystemPrompt section with the same official name/order as the ACP
append and a 1 MiB UTF-8 budget; it is never trimmed, interpolated or rewritten.
The MCP declaration is the standard stdio or Streamable HTTP shape; the Host is
the authority for capacity, normalized-name uniqueness, absolute command, URL
and header legality, and it mounts through the official Agent-scoped MCP
Fiber/maintenance path. The append is acquired before the MCP set; both must
become ready before the handle is published. A refusal or failure releases only
what THIS open requested and never another handle's contribution.

Same-kind exclusivity is exact-Agent scoped: another ACP or Native MCP set on
the same live Agent is refused while the first is pending, active, retiring or
cleanup-unconfirmed, and the official same-section rule is the only SystemPrompt
append exclusivity. Different kinds may coexist across ingresses, and a plain
no-option open never conflicts with an existing contribution.

An explicit handle `close()` only guarantees the local settlement: it releases
this handle's observers, holds and retained reference but does not stop the
Host Agent/Turn/Tool and does not claim that a remote MCP server is quiescent.
The Host retires its exact MCP set at the real Agent terminal or true idle
maintenance and re-checks the official Fiber closure/tool absence; an
unconfirmed cleanup stays fenced and is not reported as success. If a hold ends
without an explicit close, only THAT handle becomes stale
(`NATIVE_CONTRIBUTION_LOST`); its subscribers receive one terminal result, its
sibling holds are retired, and ordinary handles, other ingresses and the root's
`sessionAccess` are unaffected. A normal explicit close is silent to the owned
observers. A standard stdio declaration starts from the exact Host Session
`header.cwd`; HTTP does not read that directory. Existing ACP HTTP redirect/TLS
and remote-process limitations are unchanged. A same-generation local
contribution loss is not a carrier generation loss: the root `sessionAccess`
stays `current`, while a real Connection generation loss keeps the existing
session-wide `NATIVE_GENERATION_STALE` / expired behavior.

## Root resource access

File, image and Job access address the real Session id and do not need an owned
handle:

```ts
const file = await client.readFile(sessionId, {
  path: '/absolute/host/workspace/reports/summary.bin',
  range: { offset: 0, length: 4096 },
  signal,
})
if (file.kind !== 'ok') throw new Error(file.code)

const image = await client.readAttachment(sessionId, imageRef, { signal })
if (image.kind !== 'ok') throw new Error(image.code)

let from = 0
for await (const frame of client.followJob(sessionId, jobId, { from, signal })) {
  if (frame.kind !== 'ok') break
  if (frame.value.type === 'output') from = frame.value.next
  if (frame.value.type === 'status') break
}

const stopped = await client.stopJob(sessionId, jobId)
if (stopped.kind === 'accepted') console.log(stopped.value.outcome)
```

The public operations are:

- `status`, `subscribeStatus`, `close`
- `listSessions`, `searchSessions`, `readSessionInfo`, `readSessionState`,
  `waitSession`, `readSession`, `readConfiguration`, `readSessionPolicy`,
  `resolvePrompt`
- `listWorkspaces`, `createWorkspace`, `updateWorkspaceEnvironment`,
  `checkWorkspaceEnvironmentResources`, `createSession`, `forkSession`,
  `setSessionArchived`, `openSession`
- `readSubagentModelSettings`, `setSubagentModelSettings`
- `modelCatalog`, `listPresets`, `permissionCatalog`
- `readFile`, `listFiles`, `readAttachment`, `observeJobs`, `followJob`, `stopJob`
- `readScheduleDeliveryLimits`, `scheduleCatalog`, `listSchedules`, `readSchedule`,
  `readScheduleHistory`, `createSchedule`, `editSchedule`, `runSchedule`
- `listMcpServers`, `probeMcpServer`, `restartMcpServer`
- `NativeSession.snapshot`, `history`, `subscribe`
- `prompt`, `cancel`, `updateQueue`, `resumeQueue`, `rename`
- `selectModel`, `selectPreset`, `selectPermissionPreset`, `selectPlanMode`
- `commands`, `command`, `skills`, `observeSubagents`
- `readPendingInteractions`, `answerQuestion`, `respondApproval` (owned handle, `interactionMode: 'live-query'` only)

The root passive reads never open, retain or activate a Session.
`readSessionInfo` consumes one real official `follow` opening as metadata: its
header preset is the immutable creation fact, not the current dynamic
configuration, and the opening observation is disposed after its first
snapshot. `readSessionState` and `waitSession` expose the official passive state
and wait samples: `queue` is `null` for a Session with no live Agent, and a wait
reports the official `idle`, `input-required` or `timeout` stopping reason, never
a prompt or Turn outcome. `searchSessions(query, options?)` is the official
literal, host-bounded message-content search over the streamed search provider.
`options` accepts `{ archived?, expanded?, seen?, continuation?, signal? }`:
`archived` is `'exclude' | 'include' | 'only'` and defaults to `'include'` for
Native API 2 backward compatibility, while `expanded`, `seen` and `continuation`
request later bounded pages without duplicates. It collects ranked `matches`
batches until the single `done` frame and returns `{ items, hasMore, available,
complete, progressState? }`: `available: false` is the official no-index answer,
not a transport failure; `complete: false` means some stored history is not
indexed yet; `progressState` is the official `'indexing' | 'settled' | 'failed'`
state when supplied; a stream that ends without `done` is an unavailable read,
never a successful empty list. `readConfiguration` consumes only exact sequenced
projections; a cached migration hint or an absent baseline stays unavailable.
`readSessionPolicy` is the separate live-only policy read: a cold Session is
`unavailable`, a Host that does not expose the optional method is `unsupported`,
a missing individual policy service stays a ready read with that side
`unavailable`, and no policy read gates configuration. Optional-method
`unsupported` classification applies only after a compatible-protocol attach:
an older Host on a different installed local protocol refuses the attach first
and never turns that protocol refusal into an optional-method result. `listSessions` projects
the official row's raw `agentAvailable` fact and title hint without turning a
missing title into an identity.

The cancellable root reads accept an `AbortSignal`. A signal aborted before
admission is `not-dispatched`; a cancellation after dispatch is `unavailable`;
the Client root's generation replacement and close still take precedence over a
late result. Cancelling a read never cancels or stops the Agent.

`prompt` accepts ordered text, image and file bytes. Staging uses the official
Host upload/receipt path inside the same authorized request; there is no public
generic upload-receipt maker.

`client.readFile(sessionId, { path, hostId?, baseFile?, range?, signal? })`
reads bytes through the Host's official workspace file service. `path` is an
absolute path on `hostId` (omitted `hostId` means the local Host filesystem);
a relative `path` is accepted only with an explicit absolute `baseFile`, and
resolves from its directory. The Host validates the location grammar and
authorization, byte range, regular-file check, cap and version; the Client
never resolves or stats a Client path and never opens, retains or activates
the Session. `client.readAttachment(sessionId, ref, { signal? })`
reads one complete official image reference under the Session's authorization
scope. The Session id is the permission scope, not a promise that the Session
exists or that the reference appears in its history; the official Attachment
Store validates the id/format/bytes/dimensions. The attachment call has no
business signal: a caller cancellation settles the local wait and publication,
not the Host Attachment Store read. A known native child uses its real id
directly, and a known expired child is `stale` with no parent fallback.

`client.listFiles(sessionId, { path, hostId?, signal? })` lists the direct
children of one absolute Host directory `path` (with optional `hostId`; omitted
means local) through the official `workspaceFiles.list` service. The directory
must be absolute, authorized by the Host, and confined to its workspace root;
the Client never resolves it against its own cwd. The detached result is
`{ path, entries, truncated }` in Host order; the official `path` is relative
to the authorized root (empty for the root itself), and entries carry
`{ name, type, size? }`. Listing is passive and never activates a Session. An
entry's `type: 'file'` may describe a symlink target and does not promise
`readFile` permission. A known expired native child is `stale`, with no
fallback to the ordinary Session.

Host Schedule management uses the one official `schedule` namespace: the
`readScheduleDeliveryLimits`, `scheduleCatalog`, `listSchedules`, `readSchedule`
and `readScheduleHistory` reads are passive and never activate a target Session,
while `createSchedule` and `editSchedule` apply one atomic Host update using the
official `expectedUpdatedAt` CAS and `active` pause/resume. `runSchedule`
returns a real delivery admission (`accepted` with its receipt), not a Turn
terminal. Value-level `schedule_not_found`, `delivery_cursor_not_found`,
`schedule_conflict` and `schedule_execution_pending` results are `rejected`; a
missing `schedule` namespace or method is `unsupported` (never an empty
catalog). Single/bulk deletion and the `schedule/changed` subscription are not
exposed.

`client.listMcpServers()` consumes one official Host MCP manager `watch` frame
and immediately disposes the stream. It is the whole manager roster —
configured and plugin-registered entries and retained cleanup records included
— and never an empty list when the stream ends without a frame. `configured`
means an effective configured or plugin-registered entry exists, not a
configuration source. `client.probeMcpServer(name, { signal? })` runs one
independent Host probe and keeps `closeConfirmed`/`cleanupError` separate from
its staged `ok` result. `client.restartMcpServer(name, { signal? })` dispatches
one Host manager intent at most once: `accepted` is not `connected`, and a
post-dispatch failure is `unknown` and never retried. The Host judges the name
directly, with no roster pre-read. No OAuth authorization, configuration
source, env, header, token, command, URL or credentials field is exposed; all
diagnostic text is sanitized and length-bounded. These methods use the Host MCP
manager only and are independent of the scoped `openSession` MCP lifecycle.

`command({ line, attachments?, signal? })` dispatches one explicit Host command
on the owned Session. `line` is the complete slash command line; the Client
neither trims nor rewrites it. `attachments` is an ordered array of only the
existing image/file part shapes (never text). The ordered descriptors — type,
media type, name and the `Uint8Array` reference — are captured synchronously
before the first `await`, so replacing an input array slot or mutating a
descriptor afterwards cannot change the validated submission; the bytes are not
copied or frozen, and the caller must keep the referenced bytes unmodified until
the operation settles. Images are sent inline as encoded bytes; files are staged
through the official uploader in submitted order inside the same authorized
request, and a known native child refuses a file-bearing input before staging
(`NATIVE_COMMAND_SUBAGENT_FILE_UNSUPPORTED`). `completed`
carries the official returned `commandId` and `result` (`success` or `error`);
`not-matched` proves the official owner resolved no command and carries no id.
A real upload or receipt failure before dispatch is `not-dispatched` with a
message that the command was not sent, although staging IO may already have
happened. A post-dispatch lost
acknowledgement, cancellation, transport error or invalid response is `unknown`
with no fabricated id; it is never retried or reconstructed from history. A
cancelled or closed Client does not stop an already-running Host handler.
Staged file receipts follow the official Session/storage lifetime; the SDK
exposes no receipt deletion, garbage collection or zero-residue claim.

`prompt` also accepts an optional synchronous `onRequestId(requestId)` callback.
It is called once after the official submission is minted and any staging has
completed, immediately before the business prompt is dispatched. The id is the
same official `requestId` carried by an `accepted` or `unknown` result, so a
caller can correlate live events, later acknowledgement/unknown outcomes, and
`client.resolvePrompt` without inventing an id. It is not an acceptance ACK and
does not prove that a Turn started. If the callback throws, or a close,
generation change or abort happens between mint and dispatch, the typed
pre-dispatch result may still carry that `requestId` and the prompt is not sent.
An async callback return value is not awaited and cannot gate dispatch; do not
wait inside the callback for the close or any later settlement.

Ordinary prompt files may be uploaded before `onRequestId` is called. A
`not-dispatched` result means the business prompt was not sent; it does not mean
that no Host staging IO happened. Unconsumed receipts and stored bytes follow the
official Host Session/storage lifecycle, and this API makes no promise of
immediate physical deletion.

A known native child Session uses the official child text/image/cancel route.
`prompt` refuses an input containing a file part for a known child before any
upload or business dispatch (`NATIVE_PROMPT_SUBAGENT_FILE_UNSUPPORTED`). Child
`resolvePrompt` stays unsupported while the ordinary resolver below is
unchanged. `cancel()` remains an official admission only: it is not proof that a
Turn stopped, and the SDK never starts, resumes or resends child work.

`client.resolvePrompt(sessionId, requestId, { maxMessages?, pageLimit?, signal? })`
is the read-only reconciliation path for an ordinary root Session. It does not
need an owned handle: the Session may be closed, persisted cold, or reachable
only through the roster. It returns `accepted` only when the first-generation
live binding already holds the exact accepted echo, or when a complete fixed
durable history cut contains the exact official request evidence;
fork-inherited copies are excluded. A bounded scan that cannot prove acceptance
returns `unknown`, never `rejected`. It does not resend, queue, cancel or prove
Turn completion. The defaults are 200 messages per page and 20 pages including
the first; `pageLimit` bounds the whole scan. The optional caller `signal`
cancels this read, not the original prompt. Known native child Sessions are
`unsupported` by this method, while an ordinary fork Session is a normal
ordinary Session target. A new call may read the current generation's durable
evidence after a replacement; an older call or an old owned handle never
revives.

`readSession()` and `NativeSession.history()` also read a currently discovered
native child through its official direct-parent address. These reads are
passive and do not activate the child; arbitrary ids, external executions and
stale generations are not guaranteed to resolve. `observeSubagents()` reports
`unavailable` for a known child whose activity cannot be proven from the current
Session roster or an official passive state sample; it does not turn missing
activity evidence into `inactive`. A superseded Session aggregate stays stale
and a fresh attach must rediscover the child.

`skills()` reads the official Session-addressed human-invocable catalog: each
entry carries only its identifier, description, optional `whenToUse` and
`modelInvocable` flag. It is independent of `commands()`, never returns skill
bodies or paths, and does not select or execute a skill. To invoke one, send
its literal `/name ...` prompt; the Host owns skill-body admission.

## Durable Workspace and settings mutations

`listWorkspaces()` returns one official Workspace-registry baseline:
`{ items, archivedSessionIds, pinnedSessionIds }`. `items` preserves Host order
and each row's official Session membership; the archive and pin sets are
registry-global facts, not per-row membership. When the Host supplies them, each
item's `environmentId` is the official default environment id and
`additionalPaths` lists saved extra directory paths beyond the main `path` in
Host order; `createWorkspace(path)` likewise includes the official
`environmentId` on its returned Workspace when supplied. `createSession` takes
exactly one location: an official `workspaceId` or one absolute Host `cwd` (for example, `C:\work\project` on Windows). The cwd
string is sent verbatim; the Client never trims, resolves, stats or rewrites it
to its own filesystem. Omitting both keeps the official Host default. The
WorkspaceId-only rule in
[host-client.md](../architecture/host-client.md#client-composition-session-references-and-the-real-surface)
remains the TUI/surface creation contract; the explicit cwd input exists only on
the Native entry.

```ts
const roster = await client.listWorkspaces()
if (roster.kind !== 'ok') throw new Error(roster.code)
const workspace = roster.value.items.find(row => row.title === 'Project')
if (workspace === undefined) throw new Error('Workspace is missing')
const created = await client.createSession({ workspaceId: workspace.workspaceId, agentPreset: 'standard' })
const inHostCwd = await client.createSession({ cwd: '/absolute/host/path', agentPreset: 'standard' })
if (created.kind !== 'committed' || inHostCwd.kind !== 'committed') throw new Error('Session create failed')

const archived = await client.setSessionArchived(created.value.sessionId, true)
if (archived.kind === 'committed') console.log(archived.value.archivedSessionIds)
```

`setSessionArchived(sessionId, archived)` dispatches one official archive or
unarchive and answers the Registry's complete returned archive set. Archive
sends no `stopActivity`, so an active Session is refused as
`workspace/session-active`; it never deletes the Session or its artifacts, and
the official archive mutation also clears that Session's pin. Unarchive is the
official idempotent no-op for an already unarchived id. An unknown id is
`session/not-found` for archive. A dispatched outcome that cannot be proven is
`unknown` and is never retried or rolled back.

`updateWorkspaceEnvironment(environmentId, resources)` replaces the complete
saved resource list and returns a detached
`NativeMutationResult<NativeWorkspaceEnvironment>`. Paths obey the
authenticated Host platform's fully-qualified Workspace rules; the Client never
stats, resolves or deduplicates them.
`checkWorkspaceEnvironmentResources(resources, { signal? })` is a passive
single-argument Host availability check with Client-side abort; empty lists
and relative candidate paths are forwarded to the Host rather than rejected
locally. An unknown dispatched result is never retried.

`readSubagentModelSettings()` reads the official
`subagent-model-selection-settings` namespace once and projects typed
`effective`/`inherited`, `writable`, the display-only `revision` and an opaque
`expected` capture. That capture is bound to the actual Client root and
Connection generation of the read; it is local writer provenance, not an
authorization credential. A write keeps it and sends one two-field CAS
mutation:

```ts
const read = await client.readSubagentModelSettings()
if (read.kind !== 'ok') throw new Error(read.code)
const written = await client.setSubagentModelSettings({
  expected: read.value.expected,
  enabled: true,
  allowedModels: [{ provider: 'qualified-provider', model: 'qualified-model' }],
})
if (written.kind === 'confirmed') console.log(written.value.revision)
else if (written.kind === 'accepted-unverified') console.log(written.code)
```

Only the original capture proves the writer's original-read provenance; a
numeric `revision` is not accepted as a substitute. A capture from another
Client root is `NATIVE_SETTINGS_EXPECTED_FOREIGN`, an old generation of the
same root is `stale` and a read-only provider is `NATIVE_SETTINGS_READ_ONLY`.
The numeric `revision` is scoped to the live official Settings-provider
lifetime; it is not a globally unique durable version. `confirmed`
means the official ACK plus one fresh same-authority readback matching both
typed fields; `accepted-unverified` means the ACK was real but the readback
could not confirm it; `settings/conflict` is the Host's stale-revision refusal;
a lost ACK is `unknown` and may have committed. The setting changes future
fresh top-level Sessions only: it never rewrites an existing Agent or Session
policy, and a fresh child inherits its exact parent Session policy at creation.

## Results and currentness

Each operation family returns its own truthful outcome; there is no universal
result type.

- `NativeReadResult<T>` is `ok(value)` plus the actual `rejected`,
  `unsupported`, `unavailable`, `stale` or `closed` failure. Status, roster,
  Session snapshot/history/projection reads, root configuration, commands,
  skills, file/attachment reads, catalog reads and observations use it. A read
  is never `accepted`, `committed` or `unknown`.
- `NativeCancellableReadResult<T>` is `NativeReadResult<T>` plus the real
  `not-dispatched` arm used only by a root passive read whose caller signal was
  already aborted before admission. `NativeSession.configuration()` and the
  former aggregate `policy` field are retired: consumers call
  `client.readConfiguration(sessionId)` and `client.readSessionPolicy(sessionId)`
  independently.
- `NativeMutationResult<T>` is `committed(value)` plus the actual write
  failures. Workspace create, `updateWorkspaceEnvironment`, `setSessionArchived`, rename,
  model/preset/permission/Plan selection use it. `command()` returns its own
  `NativeCommandOutcome`: `completed` with the
  official `commandId`/`result`, `not-matched`, or a real failure (the
  pre-dispatch `not-dispatched` arm is specific to the public command caller).
- `NativeSubagentModelSettingsMutationResult` is its own write family:
  `confirmed(freshSameAuthoritySettings)`, `accepted-unverified` for a real ACK
  that could not be reconfirmed, or the actual `rejected`/`unknown`/`stale`/
  `closed`/`unavailable` failure. It is never a `NativeMutationResult` commit.
  The read is a `NativeCancellableReadResult<NativeSubagentModelSettings>`.
  `cancel`, `updateQueue` and `resumeQueue` return `NativeAdmissionResult<undefined>`:
  `accepted` is an official admission acknowledgement, not proof that a Turn
  stopped or queue content changed; `resumeQueue` is wake admission only, never
  Turn completion, and the Host enforces queue mutability.
- `createSession` returns `NativeCreateResult`: `committed({sessionId})` for an
  actual official identity; `published-with-error` when the official
  `session/workspace-attach-failed` error carries the actual, non-empty
  published Session id; or a truthful failure. An `unknown` create never
  invents a published id, never retries and may be reconciled through the
  Session roster.
- `forkSession(sourceSessionId, { atSeq?, signal? })` dispatches one official
  `session.fork` with `allowMigration: false`: omitting `atSeq` selects the
  Host's latest completed-turn cut, and an explicit `atSeq` must be a
  non-negative safe integer; the Host owns the actual cut resolution.
  `NativeForkResult` is detached:
  `committed({sessionId})` for a real receipt; `published-with-error` only when
  the official `session/workspace-attach-failed` carries the actual published
  `sessionId`, preserving its optional `workspaceId`;
  `not-dispatched` only for a caller signal already aborted before dispatch;
  `unsupported` when the Host does not expose `session.fork` or the Gateway
  reports the method or invocation unavailable; `rejected` only for proven
  pre-effect refusals; `unknown` for every post-dispatch or indeterminate
  outcome (never retried); and the root `closed`/`unavailable` failures. A
  real fork receipt stays that receipt even if the Connection generation is
  replaced while it is in flight. The method never goes through the TUI
  session manager, changes title or selection, renames the child, copies local
  history, or implicitly migrates or activates the source.
- `openSession` returns `NativeOpenResult` (`ok(NativeSession)` or the actual
  open failure). Prompt and prompt resolution keep their accepted / unknown
  request-id contract.

`modelCatalog()`, `listPresets()` and `permissionCatalog()` are three
independent one-shot reads. Each dispatches exactly its own official service
call; none depends on the other two, and there is no aggregate catalog entry.
Each captures the actual current Connection generation and root lifetime before
dispatch: a close before publication is `closed`, a replaced generation is
`stale`, and a later call on a new current generation may succeed. A held
successful response never revives a superseded read. Independent calls make no
cross-namespace atomicity promise.

A committed `rename`, `selectModel` or `selectPreset` result is the historical
Host commit acknowledged by that call; a later configuration change or failed
independent read does not rewrite it. `selectPermissionPreset` and
`selectPlanMode` return the real matching projection, including a legitimately
queued Plan target, and remain `unknown` when that target cannot be confirmed;
such an unknown may retain the already-settled official `commandId` for
correlation. An `unknown` result is never retried automatically.

A successful prompt acceptance is not a Turn terminal. Durable history and live
events carry the authoritative message/turn/seq join. Old generations, foreign
bindings and late answers are dropped; a missing history/live cut requires
reconciliation rather than a fabricated event. Calls never auto-retry.

A Native Session aggregate is current only during its Client root's first
continuous authenticated Connection generation. Loss or replacement of that
generation terminally stales the existing Session subscribers and stateful
Session methods; opening the same Session again on that stale root also returns
`stale`. Previously returned DTOs may be retained as last-known data, but they
are not current. To recover, keep the original `expectedScopeId`,
`expectedInstanceId` and `sessionId`, await `client.close()`, attach to the same
Host identity and open the Session again. `connected` describes the carrier,
not aggregate freshness. The Client never restarts the Host or replays a
mutation.

Independent root reads, creates and mutations (`listSessions`, `searchSessions`,
`readSessionInfo`, `readSessionState`, `waitSession`, `readSession`,
`readConfiguration`, `readSessionPolicy`, `listWorkspaces`, `createWorkspace`,
`updateWorkspaceEnvironment`, `checkWorkspaceEnvironmentResources`,
`createSession`) and actual Job observation keep their own official
generation/stream contracts. A live forwarded
Question/Approval is likewise governed by its actual invocation identity and
signal. Continued Questions from a stale aggregate are not offered, and a late
old answer is revoked.

For a normally opened Session on its first continuous Connection generation,
Session or projection state can change without a new journal revision. The
subscriber reports that change as `change.kind: 'state'` at the same revision,
not as a durable event: `append` and `settle-assistant` are the only real
journal deltas, and every other cut — the first window, a revision gap, a
replace, a prepend or a different cut at the same revision — is a complete
`baseline`.
`window.entries` is the immutable current contiguous cut and stays readable
after a later publication; consumers do not need to know whether the
implementation materialized it eagerly or lazily.

`snapshot.historyWasPartial` is the official sticky history-partial fact: a
later history page never clears it. `snapshot.openState` and `openError` carry a
real terminal Session stream failure, which is a visible state even without a
new journal revision. `snapshot.projections` is `current` with its actual
values, or `unavailable` with the real reason (`idle`, `loading`,
`migration-required` or `error`); an unavailable read never republishes a cached
value as current, and `window.hasMore` describes only the current event cut.

`listSessions()` returns one actual Host list sample in the Host's order. A
failed or superseded read never turns an older cached roster into a successful
result. `listWorkspaces()` likewise returns the one official Workspace
baseline described above in Host order; loss or Client close never publishes
an older Workspace roster as a fresh success. Workspace membership is not a
running, writable, or unarchived-Session list. Select a returned `workspaceId`,
or pass an explicit absolute Host `cwd`, when a new Session is needed. `client.observeJobs(sessionId, listener)` observes the official whole-set roster
of that Session's detached or otherwise non-attached jobs, plus the same
non-attached unowned jobs; an attached foreground job is omitted until it
detaches. A carrier gap reports
`stale` and recovers from the replacement generation's first whole-set frame; a
non-carrier terminal failure retires that observer and remains a failure. Job
recovery does not revive a stale Session aggregate. `client.followJob(sessionId,
jobId, { from?, signal? })` is a lazy single-generation `AsyncIterable` of
`opened` / `output` / `status` frames over absolute UTF-8 byte offsets. It opens
no stream until the first `next()` and, on a successful observation, yields one
`opened` anchor, then output, then one terminal `status`. The caller resumes
with the prior `output.next`, and `lossy`/`gapBefore` are the Host's real
retention facts. The terminal `status` is the official settlement projection,
not a guarantee that every historical byte was delivered losslessly or that the
producer's OS resources are already quiesced. It never consumes the model
cursor and never auto-resumes. `client.stopJob(sessionId, jobId)` is one human
kill admission: `requested` or `already-finished`, never a claim that execution
already stopped. `return`, caller abort and root close release the actual
observation stream without stopping the Job.

Question requests use the official `question/detail/header/options/multiSelect/
intent` fields and answers use `selected` plus optional `custom`. Approval
callbacks return one of `allowed-once`, `rejected`, `cancelled` or `unavailable`.
Live requests carry the official callId when present; blocking requests without
a callId remain answerable through their original invocation. Closing a Session
handle withdraws that handle's local callback attempt, not the Host decision;
an eligible handle for the same Session binding and generation may receive the
still-pending invocation. The callback signal revokes that local delivery; root
close, generation loss or official settlement prevents a late answer. Continued
answers still require their official keyed continued state.

Attaching with `interactionMode: 'live-query'` (mutually exclusive with
`onQuestion`/`onApproval`; the default `'callbacks'` mode is unchanged) exposes
`readPendingInteractions({ waitMs?, signal? })`,
`answerQuestion(ref, answer, { signal? })` and
`respondApproval(ref, 'allowed-once' | 'rejected', { signal? })` on the owned
handle. Its snapshot is `completeness: 'observed-only'` for this exact Session
handle, never a complete pending enumeration and an empty snapshot never proves
nothing is pending. A copyable `NativeInteractionRef` carries `scopeId`,
`instanceId`, `sessionId`, `kind`, the official Host `eventId` and an optional
`callId` — never a client id, Cookie or Agent reference. Other Sessions'
deliveries stay parked: this Client never calls `next()` for them and never
answers on their behalf. `respondApproval` accepts only `'allowed-once' |
'rejected'`. An unknown `eventId` is `not-observed` (a reference for another
scope, instance, Session or kind is `rejected`) with no outbound RPC;
`revoked` means the official delivery ended before any response was dispatched;
`acknowledged-unconfirmed` means only that the Host acknowledged the
`$events/result` request and never that this Client's answer won. Any dispatched
outcome that cannot be confirmed is `unknown` and is never retried. Authoritative
full pending enumeration, a strong winner receipt, and cross-process continued
Question responses are not claimed by this mode.

## Official semantics and limits

- DSH owns API Peer issuance and socket claim/release. An unclaimed lightweight
  Peer issued before a lost `/connect` response may remain until Host shutdown.
  The Native entry does not compensate with an extra WebSocket, retry an unknown
  authentication exchange, maintain a Peer registry or claim global quiescence.
- Official `loadProfileDirectory` / runtime resolution may perform
  installation-owned profile normalization. Native attach itself does not
  initialize a profile, install dependencies, edit user configuration, plugin
  selection or Sessions, and does not alter the TUI's profile-loading path. A
  Local attach does not edit credentials; a live Remote root owns only the
  existing credential store's background renewal lock/CAS described above.
- `selectModel` uses official Session selection. Its best-effort default
  model save is an accepted intrinsic side effect; API success means the Session
  selection was accepted, not that the global default save succeeded. PiTUI does
  not add a no-save option, restore the old default or perform unrelated global
  writes.
- Subagent observations are read-only; the subagent model-selection setting has
  its own typed two-field CAS write above. The root Job APIs expose only the
  official roster, non-consuming follow and human kill vocabulary; they add no
  Job store, poll, arbitrary process control or administration API.
