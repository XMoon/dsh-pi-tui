/**
 * Headless tests for the exit-time resume hint (pi parity): the command
 * line names the running profile and the live session id.
 * @module @xmoon76/dsh-pi-tui/resume.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { hostRunningProfile, resumeCommand, runningProfile } from '../../src/index.ts'

test('runningProfile parses the --profile flag in both spellings', () => {
  assert.equal(runningProfile(['dsh', '--profile', 'pi-tui-dev']), 'pi-tui-dev')
  assert.equal(runningProfile(['dsh', '--profile=pi-tui']), 'pi-tui')
  // A later flag wins (dsh takes the last occurrence).
  assert.equal(runningProfile(['dsh', '--profile', 'pi-tui', '--profile', 'web']), 'web')
  // Absent flag falls back.
  assert.equal(runningProfile(['dsh']), 'pi-tui')
  assert.equal(runningProfile(['dsh'], 'custom'), 'custom')
})

/** A structural Host context stand-in publishing `profileContext`. */
function hostWith(name: string | undefined): { get(key: string): unknown } {
  return { get: (key: string) => (key !== 'profileContext' || name === undefined ? undefined : { name }) }
}

test('Host profile identity overrides a conflicting argv fallback', () => {
  assert.equal(hostRunningProfile(hostWith('tui-custom'), ['dsh', '--profile', 'pi-tui']), 'tui-custom')
})

test('hostRunningProfile falls back to the argv scrape without a Host profileContext', () => {
  assert.equal(hostRunningProfile(hostWith(undefined), ['dsh', '--profile', 'pi-tui-dev']), 'pi-tui-dev')
  assert.equal(hostRunningProfile(hostWith(undefined), ['dsh']), 'pi-tui')
  assert.equal(hostRunningProfile(hostWith(undefined), ['dsh'], 'custom'), 'custom')
})

test('resumeCommand returns undefined without a session (deferred start)', () => {
  assert.equal(resumeCommand('pi-tui', ''), undefined)
  assert.equal(resumeCommand('pi-tui', '   '), undefined)
})
