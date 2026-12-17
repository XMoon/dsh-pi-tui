import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { pathToFileURL } from 'node:url'

// Vitest owns execution and exit status. This check only distinguishes
// legitimate non-applicability and filtered cases from a missing proof.
export function requireSplitResults(report, { project, file, titles = [], platform = process.platform }) {
  const results = report.testResults
  if (!report.success || !Array.isArray(results) || results.length === 0) {
    throw new Error('No successful Split test results')
  }
  if (file && (results.length !== 1 || relative(process.cwd(), results[0].name) !== file)) {
    throw new Error(`Expected exactly the selected Vitest file: ${file}`)
  }
  const tests = results.flatMap(result => result.assertionResults.map(test => ({
    ...test, file: relative(process.cwd(), result.name),
  })))
  const passed = tests.filter(test => test.status === 'passed')
  if (passed.length === 0) throw new Error('No actual Split test passed')
  if (titles.length) {
    for (const title of titles) {
      const matches = tests.filter(test => test.fullName === title)
      if (matches.length !== 1 || matches[0].status !== 'passed') {
        throw new Error(`Selected Split case did not pass: ${title}`)
      }
    }
    if (passed.length !== titles.length || passed.some(test => !titles.includes(test.fullName))) {
      throw new Error('Unexpected executed Split case')
    }
    return
  }
  // A manual file is a focused proof, not the full Release gate.
  if (file) return

  for (const result of results) {
    if (!result.assertionResults.some(test => test.status === 'passed')) {
      throw new Error(`No actual Split case passed in ${relative(process.cwd(), result.name)}`)
    }
  }
  for (const test of tests) {
    if (test.status === 'passed') continue
    const linuxPublicControl = platform === 'linux' && project === 'split-process-business'
      && test.file === 'test/integration/split-process/business/public-daemon-entry.vitest.ts'
      && ['rejects unproven native public process observations',
        'refuses an unproven public Host ownership signal and compensates truthfully'].includes(test.fullName)
    const linuxBrowser = platform === 'linux' && project === 'split-process-browser'
      && test.file === 'test/integration/split-process/browser/web-session-cooperation.vitest.ts'
      && test.fullName === 'tui business process kill keeps the browser page and the durable session'
    const darwinSeat = platform === 'darwin' && project === 'split-process-business'
      && test.file === 'test/integration/split-process/business/host-seat.vitest.ts'
      && test.fullName === 'treats a same-birth Linux zombie as dead and never as a signal target'
    const optionalDefaultPort = platform === 'linux' && project === 'split-process-optional'
      && test.file === 'test/integration/split-process/optional/independent-daemon-control.vitest.ts'
      && test.fullName === 'default Host port prefers 3081, falls back while a real blocker holds it, and retries after release'
    if (test.status !== 'skipped' || !(linuxPublicControl || linuxBrowser || darwinSeat || optionalDefaultPort)) {
      throw new Error(`Unqualified Split case (${test.status}): ${test.file}: ${test.fullName}`)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [report, project, file, ...titles] = process.argv.slice(2)
  requireSplitResults(JSON.parse(readFileSync(report, 'utf8')), { project, file, titles })
}
