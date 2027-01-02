/**
 * Static audit for the host-keybinding gate (`scripts/check-host-keybindings.mts`,
 * plan §22/§18): the real production tree must satisfy both scans, the scanning
 * OWNER set must follow the host-interaction owner that TS5 moved out of the
 * facade, and the scans must be discriminating — a NEW hard-coded chord inside a
 * scanned interaction owner fails while the sanctioned focused-component /
 * approval fixed keys stay accepted. The gate is the enforcement; this test
 * guards its rule set and its coverage policy against regressions.
 * @module @xmoon76/dsh-pi-tui/host-keybindings-gate.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { listSourceFilesUnder } from '../../scripts/application-architecture-gate.mjs'
import {
  HOST_INTERACTION_FILES,
  SCOPED_STRING_ALLOWLIST,
  findStringLabelViolations,
  scanHostKeybindingViolations,
  scannedStringFiles,
} from '../../scripts/check-host-keybindings.mts'

const ROOT = process.cwd()

/** The host-interaction owner TS5 extracted out of the TuiApp facade. */
const APPROVAL_RUNTIME = 'src/tui/interaction/approval-runtime.ts'
const APPROVAL_RUNTIME_SOURCE = readFileSync(join(ROOT, APPROVAL_RUNTIME), 'utf8')

/** The TS4 approval panel (a focused-component fixed-key owner, NOT scanned). */
const APPROVAL_DIALOG = 'src/tui/panels/approval-dialog.ts'
const APPROVAL_DIALOG_SOURCE = readFileSync(join(ROOT, APPROVAL_DIALOG), 'utf8')

test('host-keybinding scan finds host chords and nested labels but permits focused fixed keys', t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('keybinding-gate-')
  const files = {
    'src/index.ts': '',
    'src/commands.ts': '',
    'src/tui-app.ts': '',
    'src/app/bootstrap.ts': '',
    [APPROVAL_RUNTIME]: APPROVAL_RUNTIME_SOURCE,
    [APPROVAL_DIALOG]: APPROVAL_DIALOG_SOURCE,
    'src/tui/interaction/question.ts': "matchesKey(data, 'ctrl+c')",
    'src/app/bootstrap/nested.ts': "const hint = 'Ctrl+O to fold'",
    'src/tui/keybindings/ui/nested.ts': "const hint = 'Ctrl+O to fold'",
  }
  for (const [file, source] of Object.entries(files)) {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
  }
  // HOST_INTERACTION_FILES now includes the real hosted overlay host files;
  // the temp root must materialize them so the fail-closed scan reads their
  // real content instead of silently skipping missing paths.
  for (const file of HOST_INTERACTION_FILES) {
    if (file === 'src/tui-app.ts' || file === APPROVAL_RUNTIME) continue
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, readFileSync(join(ROOT, file), 'utf8'))
  }
  writeFileSync(join(root, APPROVAL_RUNTIME), APPROVAL_RUNTIME_SOURCE + "\nif (matchesKey(data, 'ctrl+x')) return { consume: true }\n")
  assert.deepEqual(scanHostKeybindingViolations(root).map(v => [v.file, v.kind]).sort(), [
    ['src/app/bootstrap/nested.ts', 'string-label'],
    [APPROVAL_RUNTIME, 'host-chord'],
    ['src/tui/keybindings/ui/nested.ts', 'string-label'],
  ].sort())
})

test('host-keybindings: the TS5 exceptions are owner- and line-scoped (fail closed)', () => {
  // Every TS5 row must be LIVE in its owning file (a stale row would be dead
  // weight) and must stay accepted there...
  assert.ok(SCOPED_STRING_ALLOWLIST.length > 0)
  const scanned = new Set(scannedStringFiles(ROOT))
  for (const row of SCOPED_STRING_ALLOWLIST) {
    assert.ok(row.file.startsWith('src/tui/keybindings/'), `${row.file} must be a keybinding-authority owner`)
    assert.ok(scanned.has(row.file), `${row.file} must be scanned`)
    const lines = readFileSync(join(ROOT, row.file), 'utf8').split('\n')
    assert.ok(lines.some(line => line.trim() === row.line), `${row.file}: the row must name a real line — ${row.line}`)
    assert.deepEqual(findStringLabelViolations(row.file, `${row.line}\n`), [], `${row.file}: the sanctioned row itself stays accepted`)
  }
  // ...while the SAME fragment stops matching as soon as the line changes: an
  // appended remappable label, an edited line, and the fragment copied into
  // another owner must all be re-flagged (the reviewer's discriminating controls).
  const first = SCOPED_STRING_ALLOWLIST[0]
  const last = SCOPED_STRING_ALLOWLIST[SCOPED_STRING_ALLOWLIST.length - 1]
  for (const row of [first, last]) {
    const appended = findStringLabelViolations(row.file, `${row.line} const hint = 'Ctrl+O to fold'\n`)
    assert.equal(appended.length, 1, `${row.file}: an appended remappable label must be re-flagged`)
    const edited = findStringLabelViolations(row.file, `${row.line} // edited\n`)
    assert.equal(edited.length, 1, `${row.file}: an edited exempted line must be re-flagged`)
  }
  // The exempted fragment in ANOTHER owner (inside the same keybinding tree and
  // outside it) is not covered: the exception names one file, not a substring.
  assert.equal(findStringLabelViolations('src/tui/keybindings/ui/list.ts', `${first.line}\n`).length, 1)
  assert.equal(findStringLabelViolations('src/tui/keybindings/ui/list.ts', `${last.line}\n`).length, 1)
  assert.equal(findStringLabelViolations('src/tui/footer/composer.ts', `${last.line}\n`).length, 1)
  // The mixed-content escape the reviewer probed (an exempted diagnostic line
  // with an ADDITIONAL remappable label appended) is no longer a bypass.
  assert.equal(
    findStringLabelViolations(
      'src/tui/keybindings/ui/recorder.ts',
      "return { key: undefined, message: 'Shift+Enter is reserved for inserting a newline. Ctrl+O to fold' }\n",
    ).length,
    1,
  )
})

test('host-keybindings: every hosted overlay file is scanned and missing files fail closed', t => {
  // The baseline host owners remain in the scan set...
  assert.ok(HOST_INTERACTION_FILES.includes('src/tui-app.ts'))
  assert.ok(HOST_INTERACTION_FILES.includes(APPROVAL_RUNTIME))
  // ...and every production source under the Phase 1A hosted-overlay zone is
  // enumerated into it automatically.
  const overlayZone = 'src/tui/surface/overlays'
  const overlayFiles = listSourceFilesUnder(join(ROOT, overlayZone)).map(rel => `${overlayZone}/${rel}`)
  assert.ok(overlayFiles.length > 0, 'Phase 1A hosted overlay sources must exist')
  for (const file of overlayFiles) {
    assert.ok(HOST_INTERACTION_FILES.includes(file), `${file} must be scanned for physical host chords`)
  }
  assert.equal(HOST_INTERACTION_FILES.length, 2 + overlayFiles.length)

  // Fail closed: a listed host owner missing from the scanned root throws
  // instead of being skipped. Omit the last listed overlay host from a temp
  // root that otherwise materializes the scanned tree.
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('keybinding-gate-missing-')
  const omitted = HOST_INTERACTION_FILES[HOST_INTERACTION_FILES.length - 1]
  const base = {
    'src/index.ts': '',
    'src/commands.ts': '',
    'src/tui-app.ts': '',
    'src/app/bootstrap.ts': '',
  }
  for (const [file, source] of Object.entries(base)) {
    if (file === omitted) continue
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
  }
  for (const file of HOST_INTERACTION_FILES) {
    if (file === omitted || file in base) continue
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, readFileSync(join(ROOT, file), 'utf8'))
  }
  assert.throws(
    () => scanHostKeybindingViolations(root),
    new RegExp(omitted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  )
})
