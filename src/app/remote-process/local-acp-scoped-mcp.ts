/**
 * Host-only Agent-scoped MCP lease for the local ACP Session View.
 *
 * One ACP `session/new|resume` MCP declaration list becomes ONE lease owned by
 * the exact View claim that admitted it. The lease mounts the official
 * `@deepseek-ai/dsh-mcp-client` plugin on the exact live Agent context during
 * its true idle maintenance phase, records only the official server instances, and
 * retires those same instances through one singleflight async terminal.
 *
 * This module owns no registry, no Session store and no second Agent lifecycle:
 * the ACP View claim remains the sole reservation/retention authority. It never
 * imports the upstream private ACP adapter; it reproduces only the already
 * verified standard ACP stdio and Streamable HTTP mapping within this
 * repository boundary.
 *
 * @module app/remote-process/local-acp-scoped-mcp
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type * as McpClientModule from '@deepseek-ai/dsh-mcp-client'
import type { McpClientHost, McpConnectionStatusHandle, McpServerInstance, McpCloseResult } from '@deepseek-ai/dsh-mcp-client'

/** The stable internal failure codes of the Host-only scoped MCP kernel. */
export type AcpScopedMcpErrorCode =
  | 'INVALID_DECLARATION'
  | 'AGENT_BUSY'
  | 'NAME_CONFLICT'
  | 'START_FAILED'
  | 'CLEANUP_UNCONFIRMED'
  | 'STALE'

/**
 * One classified scoped-MCP rejection. Messages are fixed and never contain a
 * command, argument, environment value, header, private path or spawn error.
 * `lease` is present only when at least one created instance's cleanup could not
 * be confirmed; the caller must keep that lease fenced until it is retired.
 */
export class AcpScopedMcpError extends Error {
  readonly code: AcpScopedMcpErrorCode
  readonly lease?: AcpScopedMcpLease

  constructor(code: AcpScopedMcpErrorCode, message: string, lease?: AcpScopedMcpLease) {
    super(message)
    this.name = 'AcpScopedMcpError'
    this.code = code
    if (lease !== undefined) this.lease = lease
  }
}

/** One validated standard ACP stdio server declaration. */
export interface AcpScopedMcpStdioDeclaration {
  readonly transport: 'stdio'
  /** The official normalized DSH server namespace. */
  readonly serverName: string
  /** Absolute executable path. */
  readonly command: string
  readonly args: readonly string[]
  /** Null-prototype environment map built from the ordered ACP entries. */
  readonly env: Readonly<Record<string, string>>
}

/** One validated standard ACP Streamable HTTP server declaration. */
export interface AcpScopedMcpHttpDeclaration {
  readonly transport: 'streamable-http'
  /** The official normalized DSH server namespace. */
  readonly serverName: string
  /** The exact caller-supplied HTTP(S) endpoint. */
  readonly url: string
  /** Null-prototype header map built from the ordered ACP entries. */
  readonly headers: Readonly<Record<string, string>>
}

/** One validated standard ACP server declaration. */
export type AcpScopedMcpDeclaration = AcpScopedMcpStdioDeclaration | AcpScopedMcpHttpDeclaration

/** The exact live Agent surface the Host-only kernel may touch. */
export interface AcpScopedMcpAgent {
  readonly id: string
  readonly session: {
    readonly id: string
    readonly header: { readonly cwd?: string }
  }
  readonly status: 'idle' | 'running'
  readonly ctx: Context
  /** Claim the true idle phase; throws synchronously when it is not available. */
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  /** Resolve when the whole Agent reaches quiescence. */
  whenIdle(): Promise<void>
}

/** One official visible tool definition field this boundary reads. */
export interface AcpScopedMcpToolDefinition {
  readonly name: string
}

/**
 * The official ToolService readback boundary. `getAll(agent)` is the exact
 * Agent view; reading `scopeParentOf(agent)` covers inherited names restricted
 * away from this Agent so they still count as conflicts.
 */
export interface AcpScopedMcpToolAuthority {
  getAll(scope: object): readonly AcpScopedMcpToolDefinition[]
  getAll(): readonly AcpScopedMcpToolDefinition[]
}

/** Whether the owning View still owns this exact admission. */
export type AcpScopedMcpCurrentness = 'current' | 'stale'

/**
 * ONE Agent-scoped MCP lease. It records only the exact live objects it was
 * admitted against and the official server instances it created; every
 * observable outcome is read back from the official McpClient status/closure
 * and ToolService. `retirePromise` is the singleflight terminal.
 */
export interface AcpScopedMcpLease {
  readonly agent: AcpScopedMcpAgent
  readonly session: object
  readonly serverNames: readonly string[]
  readonly servers: readonly AcpScopedMcpServer[]
  retirePromise?: Promise<void>
}

/** The exact official mount, including a mount whose activation has not succeeded. */
export interface AcpScopedMcpServer {
  readonly instance: McpServerInstance
  handle?: McpConnectionStatusHandle
  /** Only needed when ready rejected before it could return the status handle. */
  disposal?: { readonly closure: McpCloseResult | undefined }
}

// McpClientHost provides its service for the Agent context lifetime. Repeated
// leases on that same context must reuse its host, not provide it twice.
const mcpHosts = new WeakMap<Context, McpClientHost>()

function mcpHostFor(ctx: Context, mcp: typeof McpClientModule): McpClientHost {
  let host = mcpHosts.get(ctx)
  if (host === undefined) {
    // The Host already provides `mcpClientHost` through the official
    // McpServerManager; isolate this Agent-scoped host so its servers mount
    // below the exact Agent scope without colliding with that root service.
    host = new mcp.McpClientHost(ctx.isolate('mcpClientHost'))
    mcpHosts.set(ctx, host)
  }
  return host
}

/** The names this lease caused to become visible; used only for retirement readback. */
const leaseToolNames = new WeakMap<AcpScopedMcpLease, ReadonlySet<string>>()
/** The exact tool authority that admitted the lease; used only for readback. */
const leaseToolAuthority = new WeakMap<AcpScopedMcpLease, AcpScopedMcpToolAuthority>()

/** The standard server-name shape shared with the official ACP adapter. */
const VALID_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/u

/** The explicit per-Session capacity policy of this phase. */
export const MAX_ACP_MCP_SERVERS = 4

/** Explicit bounded budget for one MCP transport startup plus initial tool sync. */
export const ACP_MCP_STARTUP_TIMEOUT_MS = 20_000

/**
 * The fixed official MCP resource-tool names. A first server in one Agent
 * scope also activates these three shared read-only tools through the
 * official `mcp-resources` service; they belong to the same mount lifecycle
 * and are not part of any server's advertised `toolCount`.
 */
const MCP_RESOURCE_TOOL_NAMES = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

/** Reproduce the official ACP server-name normalization exactly. */
function normalizeServerName(name: string): string {
  if (name.trim().length === 0 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw invalidDeclaration('an MCP server name is empty or contains control characters')
  }
  if (VALID_SERVER_NAME.test(name)) return name
  const slug = name.normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 20) || 'server'
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 8)
  return `${slug}_${digest}`.slice(0, 32)
}

/** One fixed declaration failure with no caller bytes echoed. */
function invalidDeclaration(message: string): AcpScopedMcpError {
  return new AcpScopedMcpError('INVALID_DECLARATION', message)
}

function startFailed(): AcpScopedMcpError {
  return new AcpScopedMcpError('START_FAILED', 'the MCP server could not be started')
}

function staleLease(): AcpScopedMcpError {
  return new AcpScopedMcpError('STALE', 'the ACP scoped MCP admission is no longer current')
}

function cleanupUnconfirmed(lease: AcpScopedMcpLease): AcpScopedMcpError {
  return new AcpScopedMcpError('CLEANUP_UNCONFIRMED', 'the MCP server cleanup could not be confirmed', lease)
}

/** Validate one HTTP header entry without echoing its name or value. */
function validateHttpHeader(name: string, value: string): void {
  try {
    validateHeaderName(name)
    validateHeaderValue(name, value)
  } catch {
    throw invalidDeclaration('an MCP HTTP header name or value is invalid')
  }
}

/** Validate one standard ACP Streamable HTTP declaration. */
function parseHttpDeclaration(serverName: string, server: Record<string, unknown>): AcpScopedMcpHttpDeclaration {
  if (typeof server.url !== 'string' || server.url.length === 0) {
    throw invalidDeclaration(`mcpServers server "${serverName}" requires an HTTP(S) url`)
  }
  let parsed: URL
  try {
    parsed = new URL(server.url)
  } catch {
    throw invalidDeclaration(`mcpServers server "${serverName}" requires a valid HTTP(S) url`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidDeclaration(`mcpServers server "${serverName}" requires an HTTP(S) url`)
  }
  if (!Array.isArray(server.headers)) {
    throw invalidDeclaration(`mcpServers server "${serverName}" requires a standard headers array`)
  }
  const headers = Object.create(null) as Record<string, string>
  const headerNames = new Set<string>()
  for (const entry of server.headers) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidDeclaration(`mcpServers server "${serverName}" contains an invalid header entry`)
    }
    const header = entry as Record<string, unknown>
    if (typeof header.name !== 'string' || typeof header.value !== 'string') {
      throw invalidDeclaration(`mcpServers server "${serverName}" contains an invalid header entry`)
    }
    const identity = header.name.toLowerCase()
    if (headerNames.has(identity)) {
      throw invalidDeclaration(`mcpServers server "${serverName}" contains a duplicate header name`)
    }
    headerNames.add(identity)
    validateHttpHeader(header.name, header.value)
    // Keep the caller's exact name and value; the official Config receives this
    // map as data and must not trim, lower-case or merge entries.
    headers[header.name] = header.value
  }
  return {
    transport: 'streamable-http',
    serverName,
    // Keep the exact caller-supplied URL string; the official transport parses it.
    url: server.url,
    headers,
  }
}

/**
 * Validate and normalize the complete standard ACP declaration list.
 *
 * Pure and synchronous: capacity, transport, shape, executable absolute path,
 * arguments/environment, URL/header validity and duplicate normalized names are
 * all decided before any Host Workspace, Session, Agent or child process is
 * touched. Standard stdio and Streamable HTTP are supported; Legacy SSE and the
 * experimental ACP transport are rejected.
 *
 * @param servers - the raw SDK `mcpServers` list.
 * @returns the validated declarations in request order.
 */
export function parseAcpMcpServers(servers: readonly unknown[]): readonly AcpScopedMcpDeclaration[] {
  if (!Array.isArray(servers)) throw invalidDeclaration('mcpServers must be an array')
  if (servers.length > MAX_ACP_MCP_SERVERS) {
    throw invalidDeclaration(`at most ${String(MAX_ACP_MCP_SERVERS)} MCP servers are accepted per session`)
  }
  const names = new Set<string>()
  const declarations: AcpScopedMcpDeclaration[] = []
  for (const raw of servers) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalidDeclaration('an MCP server declaration must be an object')
    }
    const server = raw as Record<string, unknown>
    if (typeof server.name !== 'string') throw invalidDeclaration('an MCP server name must be a string')
    const serverName = normalizeServerName(server.name)
    if (names.has(serverName)) {
      throw invalidDeclaration(`duplicate normalized MCP server name: ${serverName}`)
    }
    names.add(serverName)
    // Standard ACP stdio has no `type` discriminator; explicit HTTP is the one
    // discriminator this phase supports. SSE, ACP, explicit stdio and unknown
    // transports remain rejected before any Host effect.
    if ('type' in server) {
      if (server.type !== 'http') {
        throw invalidDeclaration('only the standard ACP stdio and HTTP MCP transports are supported')
      }
      declarations.push(parseHttpDeclaration(serverName, server))
      continue
    }
    if (typeof server.command !== 'string' || server.command.length === 0
      || !isAbsolute(server.command) || server.command.includes('\u0000')) {
      throw invalidDeclaration(`mcpServers server "${serverName}" requires an absolute command without NUL`)
    }
    if (!Array.isArray(server.args)) {
      throw invalidDeclaration(`mcpServers server "${serverName}" requires a string args array`)
    }
    const args: string[] = []
    for (const arg of server.args) {
      if (typeof arg !== 'string' || arg.includes('\u0000')) {
        throw invalidDeclaration(`mcpServers server "${serverName}" contains an invalid argument`)
      }
      args.push(arg)
    }
    if (!Array.isArray(server.env)) {
      throw invalidDeclaration(`mcpServers server "${serverName}" requires a standard env array`)
    }
    const env = Object.create(null) as Record<string, string>
    const envNames = new Set<string>()
    for (const entry of server.env) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw invalidDeclaration(`mcpServers server "${serverName}" contains an invalid environment entry`)
      }
      const variable = entry as Record<string, unknown>
      if (typeof variable.name !== 'string' || typeof variable.value !== 'string'
        || variable.name.length === 0 || variable.name.includes('=')
        || variable.name.includes('\u0000') || variable.value.includes('\u0000')) {
        throw invalidDeclaration(`mcpServers server "${serverName}" contains an invalid environment entry`)
      }
      if (envNames.has(variable.name)) {
        throw invalidDeclaration(`mcpServers server "${serverName}" contains a duplicate environment name`)
      }
      envNames.add(variable.name)
      env[variable.name] = variable.value
    }
    declarations.push({ transport: 'stdio', serverName, command: server.command, args, env })
  }
  return declarations
}

/** One definition map snapshot of the official Agent view. */
function definitionsOf(tools: AcpScopedMcpToolAuthority, scope?: object): Map<string, AcpScopedMcpToolDefinition> {
  const definitions = scope === undefined ? tools.getAll() : tools.getAll(scope)
  const snapshot = new Map<string, AcpScopedMcpToolDefinition>()
  for (const definition of definitions) {
    if (typeof definition?.name !== 'string') continue
    snapshot.set(definition.name, definition)
  }
  return snapshot
}

/** Read the official names of one lease's exact instance set. */
function toolNamesOf(lease: AcpScopedMcpLease): ReadonlySet<string> {
  return leaseToolNames.get(lease) ?? new Set<string>()
}

/** Read official closure; a completed dispose without a status cell proves
 * activation never registered a connection generation (McpServerInstance). */
function hasUnconfirmedServers(lease: AcpScopedMcpLease): boolean {
  return lease.servers.some(server => {
    if (server.handle !== undefined) {
      const closure = server.handle.closure()
      return !closure.closeConfirmed || closure.cleanupError !== undefined
    }
    if (server.disposal === undefined) return true
    const closure = server.disposal.closure
    return closure !== undefined && (!closure.closeConfirmed || closure.cleanupError !== undefined)
  })
}

async function disposeServer(server: AcpScopedMcpServer): Promise<void> {
  const closure = await server.instance.dispose()
  if (server.handle === undefined) server.disposal = { closure }
}

/** Dispose every created instance, even if ready rejected. */
async function rollbackServers(
  lease: AcpScopedMcpLease,
  original: unknown,
): Promise<never> {
  const disposals = [...lease.servers].reverse().map(server => disposeServer(server))
  await Promise.allSettled(disposals)
  if (hasUnconfirmedServers(lease)) throw cleanupUnconfirmed(lease)
  if (original instanceof AcpScopedMcpError) throw original
  throw startFailed()
}

/** Build one lease and retain its non-authoritative readback witnesses. */
function createLease(
  agent: AcpScopedMcpAgent,
  session: object,
  serverNames: readonly string[],
  servers: readonly AcpScopedMcpServer[],
  toolNames: readonly string[],
  tools: AcpScopedMcpToolAuthority,
): AcpScopedMcpLease {
  const lease: AcpScopedMcpLease = { agent, session, serverNames, servers }
  leaseToolNames.set(lease, new Set(toolNames))
  leaseToolAuthority.set(lease, tools)
  return lease
}

/**
 * Mount one complete ACP MCP declaration list on the exact live Agent.
 *
 * The mount runs inside ONE `runMaintenance` window. Each server is created and
 * awaited in request order; after every activation the official Agent tool
 * view is diffed against the pre-request snapshot and the current server's
 * advertised count. Any pre-existing global/Agent name (including a
 * restricted-away global), any name from an earlier server in this request, or
 * any unprovable concurrent change fails the whole admission and rolls every
 * created instance back in reverse order.
 *
 * @param input - exact Agent/Session, raw declarations, tool readback and
 *   still-current fence.
 * @returns the committed lease.
 */
export async function mountAcpScopedMcp(input: {
  readonly agent: AcpScopedMcpAgent
  readonly session: object
  readonly servers: readonly unknown[]
  readonly tools: AcpScopedMcpToolAuthority
  readonly stillCurrent: () => AcpScopedMcpCurrentness
  /** Request/connection cancellation for a pending startup. */
  readonly signal?: AbortSignal
}): Promise<AcpScopedMcpLease> {
  const { agent, session, tools, stillCurrent } = input
  const declarations = parseAcpMcpServers(input.servers)
  if (declarations.length === 0) throw invalidDeclaration('at least one MCP server is required')
  if (input.session !== agent.session) throw staleLease()
  // Only stdio needs the exact Session cwd (the official child spawn cwd). An
  // HTTP-only declaration list must not depend on the Session/filesystem cwd.
  let cwd: string | undefined
  if (declarations.some(declaration => declaration.transport === 'stdio')) {
    const rawCwd = agent.session.header.cwd
    if (typeof rawCwd !== 'string' || rawCwd.length === 0 || !isAbsolute(rawCwd) || rawCwd.includes('\u0000')) {
      throw startFailed()
    }
    try {
      cwd = realpathSync(rawCwd)
    } catch {
      throw startFailed()
    }
  }
  if (agent.status !== 'idle') throw new AcpScopedMcpError('AGENT_BUSY', 'the session agent is busy')

  // The Host bundle loads before the official profile boot installs its
  // module-resolution interception, so official peers used only after boot
  // stay dynamic and resolve through that interception exactly like the MCP
  // client host. A static import would break a real installed profile whose
  // node_modules carries only this package.
  const mcp = await import('@deepseek-ai/dsh-mcp-client')
  const { scopeParentOf } = await import('@deepseek-ai/dsh-scope')
  const serverNames = declarations.map(declaration => declaration.serverName)
  const mounted: AcpScopedMcpServer[] = []
  const observedToolNames: string[] = []
  const requestAborted = (): boolean => input.signal?.aborted === true
  let jobEntered = false
  try {
    return await agent.runMaintenance(async signal => {
      jobEntered = true
      try {
        if (signal.aborted) throw staleLease()
        if (requestAborted()) throw staleLease()
        if (stillCurrent() !== 'current') throw staleLease()
        const host = mcpHostFor(agent.ctx, mcp)
        const beforeAgent = definitionsOf(tools, agent)
        // rc.2 selects native tool roots in the preset's standing scope,
        // not on the Host root. Read the enclosing scope to include names
        // restricted away from this Agent without selecting another root.
        const beforeInheritedNames = new Set(definitionsOf(tools, scopeParentOf(agent)).keys())
        const previousNames = new Set(beforeAgent.keys())
        for (const declaration of declarations) {
          if (signal.aborted || requestAborted()) throw staleLease()
          if (stillCurrent() !== 'current') throw staleLease()
          let instance: McpServerInstance
          try {
            const common = {
              serverName: declaration.serverName,
              startupTimeoutMs: ACP_MCP_STARTUP_TIMEOUT_MS,
              failOnStartupError: true,
              expandTemplates: false,
              reconnect: { enabled: false, initialDelayMs: 500, maxDelayMs: 500, maxAttempts: 1 },
            }
            let config: McpClientModule.Config
            if (declaration.transport === 'stdio') {
              config = mcp.Config({
                transport: 'stdio',
                ...common,
                command: declaration.command,
                args: [...declaration.args],
                env: declaration.env as Record<string, string>,
                // `cwd` was resolved once above because at least one stdio
                // declaration exists in this request.
                cwd: cwd as string,
              })
            } else {
              const validated = mcp.Config({
                transport: 'streamable-http',
                ...common,
                url: declaration.url,
                headers: declaration.headers as Record<string, string>,
              })
              // The official Config schema treats headers as a dict; keep the
              // caller's exact null-prototype map after validation so legal
              // data keys and literal values survive unchanged.
              config = { ...validated, headers: declaration.headers as Record<string, string> } as McpClientModule.Config
            }
            instance = host.mount(config)
          } catch {
            throw startFailed()
          }
          const server: AcpScopedMcpServer = { instance }
          mounted.push(server)
          try {
            server.handle = await awaitInstanceReady(server, input.signal)
          } catch (error) {
            if (error instanceof AcpScopedMcpError) throw error
            if (requestAborted()) throw staleLease()
            throw startFailed()
          }
          if (signal.aborted || requestAborted() || stillCurrent() !== 'current') throw staleLease()
          const status = server.handle.current()
          if (status.state !== 'connected') throw startFailed()
          const after = definitionsOf(tools, agent)
          const changed: string[] = []
          for (const [name, definition] of after) {
            if (previousNames.has(name) && beforeAgent.get(name) === definition) continue
            changed.push(name)
          }
          const removed = [...previousNames].filter(name => !after.has(name))
          const newResourceTools = changed.filter(name => MCP_RESOURCE_TOOL_NAMES.has(name))
          if (removed.length > 0 || changed.length !== status.toolCount + newResourceTools.length) {
            // The official ToolService exposes visible definitions but no
            // per-registration owner; an exact count/name diff plus the fixed
            // official MCP resource-tool set is the only real-metadata proof
            // available in this release. Any unprovable concurrent change fails
            // closed instead of guessing ownership.
            throw startFailed()
          }
          for (const name of changed) {
            if (beforeInheritedNames.has(name) || beforeAgent.has(name) || observedToolNames.includes(name)) {
              throw new AcpScopedMcpError('NAME_CONFLICT', 'an MCP tool name collides with an existing visible tool')
            }
          }
          observedToolNames.push(...changed)
          for (const name of changed) previousNames.add(name)
          for (const [name, definition] of after) beforeAgent.set(name, definition)
        }
        if (signal.aborted || requestAborted() || stillCurrent() !== 'current') throw staleLease()
        return createLease(agent, session, serverNames, [...mounted], [...observedToolNames], tools)
      } catch (error) {
        // Roll back INSIDE the same true idle-maintenance window: the
        // ReactLoopAgent releases maintenance (and may wake queued TUI work)
        // before its caller sees the rejection, so any instance disposal outside
        // this callback would expose a rejected server's tools to a live turn.
        if (mounted.length === 0) {
          if (error instanceof AcpScopedMcpError) throw error
          throw startFailed()
        }
        const failedLease = createLease(agent, session, serverNames, [...mounted], [...observedToolNames], tools)
        return await rollbackServers(failedLease, error)
      }
    })
  } catch (error) {
    if (!jobEntered) {
      if (error instanceof AcpScopedMcpError) throw error
      throw new AcpScopedMcpError('AGENT_BUSY', 'the session agent is busy')
    }
    // Every failure that owns an instance is already classified and rolled back
    // inside the maintenance window. The remaining errors are the classified
    // admission/cleanup result itself.
    if (error instanceof AcpScopedMcpError) throw error
    throw startFailed()
  }
}

/** Await official readiness; an aborted request closes the pending instance
 * through the same disposal owner before the maintenance window can end. */
async function awaitInstanceReady(
  server: AcpScopedMcpServer,
  signal: AbortSignal | undefined,
): Promise<McpConnectionStatusHandle> {
  const ready = server.instance.ready
  if (signal === undefined) return await ready
  let abortDisposal: Promise<void> | undefined
  let removeAbort = (): void => {}
  const abort = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => {
      abortDisposal = disposeServer(server).then(
        () => { reject(staleLease()) },
        () => { reject(staleLease()) },
      )
    }
    if (signal.aborted) onAbort()
    else {
      signal.addEventListener('abort', onAbort, { once: true })
      removeAbort = () => signal.removeEventListener('abort', onAbort)
    }
  })
  try {
    return await Promise.race([ready, abort])
  } catch (error) {
    if (signal.aborted) throw staleLease()
    throw error
  } finally {
    removeAbort()
    await abortDisposal
  }
}

/**
 * Retire one lease exactly once.
 *
 * The singleflight waits for whole-Agent quiescence, regains the true idle
 * maintenance phase exactly once per attempt, disposes every exact instance in
 * reverse order and reads the official closure for each. A busy Agent is not a
 * terminal fact: the task waits on `whenIdle()` and retries. A real cleanup
 * failure keeps the lease and its fence instead of pretending retirement.
 *
 * @param lease - the exact lease returned by {@link mountAcpScopedMcp}.
 */
export async function retireAcpScopedMcp(lease: AcpScopedMcpLease): Promise<void> {
  const active = lease.retirePromise ??= (async () => {
    const tools = leaseToolAuthority.get(lease)
    const expectedNames = toolNamesOf(lease)
    // A disposed Agent cannot run maintenance again; its scoped instances were
    // released by the Agent context itself, so only the official closure and
    // tool absence remain to be checked.
    if (lease.agent.ctx.fiber.uid === null) {
      if (hasUnconfirmedServers(lease)) throw cleanupUnconfirmed(lease)
      verifyToolAbsence(lease, tools, expectedNames)
      return
    }
    for (;;) {
      let entered = false
      try {
        await lease.agent.runMaintenance(async signal => {
          entered = true
          if (signal.aborted) throw staleLease()
          for (const server of [...lease.servers].reverse()) await disposeServer(server)
        })
      } catch (error) {
        if (!entered) {
          if (lease.agent.ctx.fiber.uid === null) break
          await lease.agent.whenIdle()
          continue
        }
        if (hasUnconfirmedServers(lease)) throw cleanupUnconfirmed(lease)
        if (error instanceof AcpScopedMcpError) throw error
      }
      if (hasUnconfirmedServers(lease)) throw cleanupUnconfirmed(lease)
      verifyToolAbsence(lease, tools, expectedNames)
      return
    }
    if (hasUnconfirmedServers(lease)) throw cleanupUnconfirmed(lease)
    verifyToolAbsence(lease, tools, expectedNames)
  })()
  try {
    return await active
  } catch (error) {
    // A rejected attempt is not a terminal responsibility. The exact claim
    // keeps `mcpLease` fenced, and a later real terminal (Agent disposal or a
    // later close/retry) starts ONE fresh singleflight attempt.
    if (lease.retirePromise === active) lease.retirePromise = undefined
    throw error
  }
}

/**
 * Verify one lease's real terminal facts WITHOUT entering maintenance: every
 * exact instance reports the official confirmed closure and every tool name the
 * lease published is absent from the exact Agent view.
 *
 * This is the narrow verifier shared by normal retirement (inside the
 * maintenance window) and the later-terminal rechecks owned by the shared
 * Host-entry reservation owner (`agent/disposed`, post-driver shutdown). It
 * never disposes an instance and never retries an unsafe cleanup attempt.
 *
 * @param lease - the exact lease whose end is being re-checked.
 */
export async function verifyAcpScopedMcpTerminal(lease: AcpScopedMcpLease): Promise<void> {
  if (hasUnconfirmedServers(lease)) throw cleanupUnconfirmed(lease)
  verifyToolAbsence(lease, leaseToolAuthority.get(lease), toolNamesOf(lease))
}

/** Confirm every tool name the lease published is absent from the exact Agent view. */
function verifyToolAbsence(
  lease: AcpScopedMcpLease,
  tools: AcpScopedMcpToolAuthority | undefined,
  expectedNames: ReadonlySet<string>,
): void {
  if (tools === undefined || expectedNames.size === 0) return
  let visible: Map<string, AcpScopedMcpToolDefinition>
  try {
    visible = definitionsOf(tools, lease.agent)
  } catch (error) {
    // rc.2 keeps an unloaded root selection as `TOOL_REGISTRY_UNAVAILABLE`
    // rather than falling back to another root. After Host shutdown the root
    // is unloaded; with every server closure already confirmed, no tool can be
    // selected for this Agent and absence is proven by that official state.
    if ((error as { readonly code?: unknown } | null)?.code === 'TOOL_REGISTRY_UNAVAILABLE') return
    throw error
  }
  for (const name of expectedNames) {
    if (visible.has(name)) throw cleanupUnconfirmed(lease)
  }
}
