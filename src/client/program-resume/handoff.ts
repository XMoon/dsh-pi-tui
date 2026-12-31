/**
 * The private program-resume handoff between the daemon supervisor and its
 * foreground Client, plus the environment keys the OSC 7577 sender owns.
 *
 * The handoff carries only non-secret launch facts. The capability token rides
 * in its own protocol environment variable and is never duplicated into this
 * JSON, a log, argv, a Session or a Host DTO.
 *
 * @module @xmoon76/dsh-pi-tui/client/program-resume/handoff
 */

/** The protocol's capability environment variable. */
export const PROGRAM_RESUME_TOKEN_ENV = 'OSC7577_TOKEN'

/** The private, versioned supervisor -> foreground Client fact channel. */
export const PROGRAM_RESUME_HANDOFF_ENV = 'SPLIT_PROCESS_OSC7577_V1'

/** The v2 fact channel carrying one verified managed overlay identity. */
export const PROGRAM_RESUME_HANDOFF_V2_ENV = 'SPLIT_PROCESS_OSC7577_V2'

/** A hard ceiling on the decoded handoff (it carries paths, not payloads). */
const MAX_HANDOFF_BYTES = 16 * 1024

/** The verified managed fast-startup overlay carried by a v2 handoff. */
export interface ProgramResumeManagedOverlay {
  readonly path: string
  readonly sha256: string
}

/** The v1 non-secret launch facts one OSC 7577 sender may use. */
export interface ProgramResumeLaunchFactsV1 {
  readonly version: 1
  /** The real owning public daemon supervisor process. */
  readonly ownerPid: number
  /** The official absolute DSH home. */
  readonly home: string
  /** The official Profile name. */
  readonly profile: string
  /** The backend the launch actually used, pinned into the resume command. */
  readonly backend: 'daemon'
  /** The real Client launch cwd, not a later Host working directory. */
  readonly cwd: string
  /** The absolute Node executable that will run the resume command. */
  readonly nodePath: string
  /** The real `@deepseek-ai/dsh` JS entry resolved from the install anchor. */
  readonly cliPath: string
}

/** The v2 non-secret launch facts: v1 plus the verified managed overlay. */
export interface ProgramResumeLaunchFactsV2 {
  readonly version: 2
  readonly ownerPid: number
  readonly home: string
  readonly profile: string
  readonly backend: 'daemon'
  readonly cwd: string
  readonly nodePath: string
  readonly cliPath: string
  readonly managedOverlay: ProgramResumeManagedOverlay
}

/** The non-secret launch facts one OSC 7577 sender may use. */
export type ProgramResumeLaunchFacts = ProgramResumeLaunchFactsV1 | ProgramResumeLaunchFactsV2

/** The captured pair, still in its untrusted environment form. */
export interface ProgramResumeHandoffCapture {
  readonly token: string | undefined
  readonly handoff: string | undefined
  readonly handoffVersion?: 1 | 2
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read and delete all three OSC 7577 environment fields in ONE synchronous step.
 * The caller decides whether the captured values are trustworthy; the raw
 * strings never remain ambient for a later child.
 */
export function takeProgramResumeHandoff(env: NodeJS.ProcessEnv): ProgramResumeHandoffCapture {
  const token = env[PROGRAM_RESUME_TOKEN_ENV]
  const handoffV1 = env[PROGRAM_RESUME_HANDOFF_ENV]
  const handoffV2 = env[PROGRAM_RESUME_HANDOFF_V2_ENV]
  delete env[PROGRAM_RESUME_TOKEN_ENV]
  delete env[PROGRAM_RESUME_HANDOFF_ENV]
  delete env[PROGRAM_RESUME_HANDOFF_V2_ENV]
  if (handoffV1 !== undefined && handoffV2 !== undefined) return { token, handoff: undefined }
  if (handoffV2 !== undefined) return { token, handoff: handoffV2, handoffVersion: 2 }
  if (handoffV1 !== undefined) return { token, handoff: handoffV1, handoffVersion: 1 }
  return { token, handoff: undefined }
}

/** Encode the non-secret facts for the foreground Client environment. */
export function encodeProgramResumeHandoff(facts: ProgramResumeLaunchFacts): string {
  if (facts.version === 2) {
    return JSON.stringify({
      version: facts.version,
      ownerPid: facts.ownerPid,
      home: facts.home,
      profile: facts.profile,
      backend: facts.backend,
      cwd: facts.cwd,
      nodePath: facts.nodePath,
      cliPath: facts.cliPath,
      managedOverlay: {
        path: facts.managedOverlay.path,
        sha256: facts.managedOverlay.sha256,
      },
    })
  }
  return JSON.stringify({
    version: facts.version,
    ownerPid: facts.ownerPid,
    home: facts.home,
    profile: facts.profile,
    backend: facts.backend,
    cwd: facts.cwd,
    nodePath: facts.nodePath,
    cliPath: facts.cliPath,
  })
}

/**
 * Decode the private handoff strictly: bounded JSON, exactly the v1 keys and
 * primitive types. Path/admission proof belongs to the caller (it needs the
 * officially resolved home/profile and the live process facts).
 * @returns the decoded facts, or undefined for any malformed shape.
 */
export function decodeProgramResumeHandoff(raw: string, expectedVersion?: 1 | 2): ProgramResumeLaunchFacts | undefined {
  if (raw === '' || Buffer.byteLength(raw, 'utf8') > MAX_HANDOFF_BYTES) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  if (parsed.version !== 1 && parsed.version !== 2) return undefined
  if (expectedVersion !== undefined && parsed.version !== expectedVersion) return undefined
  const keys = Object.keys(parsed).sort()
  const expected = parsed.version === 2
    ? ['backend', 'cliPath', 'cwd', 'home', 'managedOverlay', 'nodePath', 'ownerPid', 'profile', 'version']
    : ['backend', 'cliPath', 'cwd', 'home', 'nodePath', 'ownerPid', 'profile', 'version']
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return undefined
  if (typeof parsed.ownerPid !== 'number' || !Number.isSafeInteger(parsed.ownerPid) || parsed.ownerPid <= 0) return undefined
  const home = parsed.home
  const profile = parsed.profile
  const cwd = parsed.cwd
  const nodePath = parsed.nodePath
  const cliPath = parsed.cliPath
  if (typeof home !== 'string' || home === '') return undefined
  if (typeof profile !== 'string' || profile === '') return undefined
  if (typeof cwd !== 'string' || cwd === '') return undefined
  if (typeof nodePath !== 'string' || nodePath === '') return undefined
  if (typeof cliPath !== 'string' || cliPath === '') return undefined
  if (parsed.backend !== 'daemon') return undefined
  if (parsed.version === 2) {
    if (!isRecord(parsed.managedOverlay)) return undefined
    const managedKeys = Object.keys(parsed.managedOverlay).sort()
    if (managedKeys.length !== 2 || managedKeys[0] !== 'path' || managedKeys[1] !== 'sha256') return undefined
    const managedPath = parsed.managedOverlay.path
    const managedSha = parsed.managedOverlay.sha256
    if (typeof managedPath !== 'string' || managedPath === '') return undefined
    if (typeof managedSha !== 'string' || !/^[0-9a-f]{64}$/u.test(managedSha)) return undefined
    return {
      version: 2,
      ownerPid: parsed.ownerPid,
      home,
      profile,
      backend: 'daemon',
      cwd,
      nodePath,
      cliPath,
      managedOverlay: { path: managedPath, sha256: managedSha },
    }
  }
  return {
    version: 1,
    ownerPid: parsed.ownerPid,
    home,
    profile,
    backend: parsed.backend,
    cwd,
    nodePath,
    cliPath,
  }
}

/** Remove all protocol fields from a child-environment copy. */
export function scrubProgramResumeEnvironment(env: NodeJS.ProcessEnv): void {
  delete env[PROGRAM_RESUME_TOKEN_ENV]
  delete env[PROGRAM_RESUME_HANDOFF_ENV]
  delete env[PROGRAM_RESUME_HANDOFF_V2_ENV]
}
