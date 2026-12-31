import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  decodeProgramResumeHandoff,
  encodeProgramResumeHandoff,
  PROGRAM_RESUME_HANDOFF_ENV,
  PROGRAM_RESUME_HANDOFF_V2_ENV,
  PROGRAM_RESUME_TOKEN_ENV,
  scrubProgramResumeEnvironment,
  takeProgramResumeHandoff,
} from '../../src/client/program-resume/handoff.ts'
import { hostCandidateEnvironment } from '../../src/app/remote-process/local-host-manager.ts'
import { applyProgramResumeChildEnvironment } from '../../src/app/remote-process/program-resume-child.ts'

test('the detached Host candidate never inherits the OSC capability or a Client selector', () => {
  const source = {
    PATH: '/bin',
    [PROGRAM_RESUME_TOKEN_ENV]: 'dummy-token-replace-me',
    [PROGRAM_RESUME_HANDOFF_ENV]: '{"version":1}',
    [PROGRAM_RESUME_HANDOFF_V2_ENV]: '{"version":2}',
    DSH_PI_TUI_BACKEND: 'daemon',
    DSH_PI_TUI_ROLE: 'host',
    DSH_PI_TUI_HOST_ENTRY: '/stale/local-host.mjs',
    SPLIT_PROCESS_EXTRA_PATCH: '/stale/patch.yml',
    SPLIT_PROCESS_DSH_ANCHOR: '/stale/package.json',
  }
  const env = hostCandidateEnvironment({ dshAnchor: '/dsh/package.json', profile: 'pi-tui' }, source)
  assert.equal(env[PROGRAM_RESUME_TOKEN_ENV], undefined)
  assert.equal(env[PROGRAM_RESUME_HANDOFF_ENV], undefined)
  assert.equal(env[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined)
  assert.equal(env.DSH_PI_TUI_BACKEND, undefined)
  assert.equal(env.DSH_PI_TUI_ROLE, undefined)
  assert.equal(env.DSH_PI_TUI_HOST_ENTRY, undefined)
  assert.equal(env.SPLIT_PROCESS_EXTRA_PATCH, undefined)
  assert.equal(env.SPLIT_PROCESS_DSH_ANCHOR, '/dsh/package.json')
  assert.equal(env.SPLIT_PROCESS_PROFILE, 'pi-tui')
  assert.equal(env.PATH, '/bin')
})

test('the admitted foreground Client alone receives the token and non-secret facts', () => {
  const env: NodeJS.ProcessEnv = { PATH: '/bin' }
  const capability = {
    token: 'dummy-token-replace-me',
    facts: {
      version: 1 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
    },
  }
  applyProgramResumeChildEnvironment(env, capability)
  assert.equal(env[PROGRAM_RESUME_TOKEN_ENV], capability.token)
  const facts = decodeProgramResumeHandoff(env[PROGRAM_RESUME_HANDOFF_ENV] as string)
  assert.deepEqual(facts, capability.facts)
  assert.equal(JSON.stringify(facts).includes(capability.token), false, 'the private facts never repeat the secret')
})

test('a v1 handoff naming the retired Direct backend is rejected', () => {
  const raw = JSON.stringify({
    version: 1,
    ownerPid: 4242,
    home: '/home/user/.dsh',
    profile: 'pi-tui',
    backend: 'direct',
    cwd: '/home/user/project',
    nodePath: '/usr/local/bin/node',
    cliPath: '/opt/dsh/lib/bin.js',
  })
  assert.equal(decodeProgramResumeHandoff(raw), undefined)
})

test('the admitted child environment writes exactly the matching handoff version and clears the other', () => {
  const v1 = {
    token: 'dummy-token-replace-me',
    facts: {
      version: 1 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
    },
  }
  const envV1: NodeJS.ProcessEnv = { PATH: '/bin', [PROGRAM_RESUME_HANDOFF_V2_ENV]: '{"stale":true}' }
  applyProgramResumeChildEnvironment(envV1, v1)
  assert.equal(envV1[PROGRAM_RESUME_HANDOFF_V2_ENV], undefined)
  assert.deepEqual(decodeProgramResumeHandoff(envV1[PROGRAM_RESUME_HANDOFF_ENV] as string), v1.facts)

  const v2 = {
    token: 'dummy-token-replace-me',
    facts: {
      version: 2 as const,
      ownerPid: 4242,
      home: '/home/user/.dsh',
      profile: 'pi-tui',
      backend: 'daemon' as const,
      cwd: '/home/user/project',
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/dsh/lib/bin.js',
      managedOverlay: {
        path: '/home/user/.config/dsh-pi-ctl/startup-overlays/v1/file.json',
        sha256: 'a'.repeat(64),
      },
    },
  }
  const envV2: NodeJS.ProcessEnv = { PATH: '/bin', [PROGRAM_RESUME_HANDOFF_ENV]: '{"stale":true}' }
  applyProgramResumeChildEnvironment(envV2, v2)
  assert.equal(envV2[PROGRAM_RESUME_HANDOFF_ENV], undefined)
  assert.deepEqual(decodeProgramResumeHandoff(envV2[PROGRAM_RESUME_HANDOFF_V2_ENV] as string), v2.facts)
  assert.equal(JSON.stringify(v2.facts).includes(v2.token), false)
})

test('takeProgramResumeHandoff consumes both channels and fails closed when V1 and V2 coexist', () => {
  const both: NodeJS.ProcessEnv = {
    [PROGRAM_RESUME_TOKEN_ENV]: 'token-value',
    [PROGRAM_RESUME_HANDOFF_ENV]: '{"version":1}',
    [PROGRAM_RESUME_HANDOFF_V2_ENV]: '{"version":2}',
  }
  assert.deepEqual(takeProgramResumeHandoff(both), { token: 'token-value', handoff: undefined })
  assert.deepEqual(Object.keys(both), [])

  const onlyV2: NodeJS.ProcessEnv = {
    [PROGRAM_RESUME_TOKEN_ENV]: 'token-value',
    [PROGRAM_RESUME_HANDOFF_V2_ENV]: '{"version":2}',
  }
  assert.deepEqual(takeProgramResumeHandoff(onlyV2), { token: 'token-value', handoff: '{"version":2}', handoffVersion: 2 })
  assert.deepEqual(Object.keys(onlyV2), [])

  const onlyV1: NodeJS.ProcessEnv = {
    [PROGRAM_RESUME_TOKEN_ENV]: 'token-value',
    [PROGRAM_RESUME_HANDOFF_ENV]: '{"version":1}',
  }
  assert.deepEqual(takeProgramResumeHandoff(onlyV1), { token: 'token-value', handoff: '{"version":1}', handoffVersion: 1 })
  assert.deepEqual(Object.keys(onlyV1), [])

  const tokenOnly: NodeJS.ProcessEnv = { [PROGRAM_RESUME_TOKEN_ENV]: 'token-value' }
  assert.deepEqual(takeProgramResumeHandoff(tokenOnly), { token: 'token-value', handoff: undefined })
  assert.deepEqual(Object.keys(tokenOnly), [])

  const scrubbed: NodeJS.ProcessEnv = {
    [PROGRAM_RESUME_TOKEN_ENV]: 'x',
    [PROGRAM_RESUME_HANDOFF_ENV]: 'v1',
    [PROGRAM_RESUME_HANDOFF_V2_ENV]: 'v2',
    KEEP: '1',
  }
  scrubProgramResumeEnvironment(scrubbed)
  assert.deepEqual(scrubbed, { KEEP: '1' })
})

test('v2 handoff encoding and decoding enforce the strict nine-key managed overlay shape', () => {
  const facts = {
    version: 2 as const,
    ownerPid: 4242,
    home: '/home/user/.dsh',
    profile: 'pi-tui',
    backend: 'daemon' as const,
    cwd: '/home/user/project',
    nodePath: '/usr/local/bin/node',
    cliPath: '/opt/dsh/lib/bin.js',
    managedOverlay: {
      path: '/home/user/.config/dsh-pi-ctl/startup-overlays/v1/file.json',
      sha256: 'b'.repeat(64),
    },
  }
  const encoded = encodeProgramResumeHandoff(facts)
  const parsed = JSON.parse(encoded) as Record<string, unknown>
  assert.deepEqual(Object.keys(parsed), [
    'version', 'ownerPid', 'home', 'profile', 'backend', 'cwd', 'nodePath', 'cliPath', 'managedOverlay',
  ])
  assert.deepEqual(Object.keys(parsed.managedOverlay as Record<string, unknown>), ['path', 'sha256'])
  assert.deepEqual(decodeProgramResumeHandoff(encoded), facts)
  assert.deepEqual(decodeProgramResumeHandoff(encoded, 2), facts)
  assert.equal(decodeProgramResumeHandoff(encoded, 1), undefined)
  const v1Encoded = encodeProgramResumeHandoff({
    version: 1,
    ownerPid: 4242,
    home: '/home/user/.dsh',
    profile: 'pi-tui',
    backend: 'daemon',
    cwd: '/home/user/project',
    nodePath: '/usr/local/bin/node',
    cliPath: '/opt/dsh/lib/bin.js',
  })
  assert.equal(decodeProgramResumeHandoff(v1Encoded, 2), undefined)
  assert.equal(decodeProgramResumeHandoff(JSON.stringify({ ...parsed, managedOverlay: { ...facts.managedOverlay, extra: 1 } })), undefined)
  assert.equal(decodeProgramResumeHandoff(JSON.stringify({ ...parsed, managedOverlay: { ...facts.managedOverlay, path: '' } })), undefined)
  assert.equal(decodeProgramResumeHandoff(JSON.stringify({ ...parsed, managedOverlay: { ...facts.managedOverlay, sha256: 'ABC' } })), undefined)
  assert.equal(decodeProgramResumeHandoff(JSON.stringify({ ...parsed, extra: 1 })), undefined)
  const { managedOverlay: _omitted, ...withoutOverlay } = parsed
  void _omitted
  assert.equal(decodeProgramResumeHandoff(JSON.stringify(withoutOverlay)), undefined)
})
