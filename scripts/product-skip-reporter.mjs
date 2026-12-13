import { acceptedSkipPatterns } from './lib/accepted-test-skips.mjs'

/** Native full Product CI: classify actual skip/todo outcomes using the existing policy. */
export default class ProductSkipReporter {
  onTestRunEnd(modules) {
    const patterns = acceptedSkipPatterns()
    for (const module of modules) {
      for (const test of module.children.allTests()) {
        const result = test.result()
        if (test.options.mode !== 'todo' && result.state !== 'skipped') continue
        if (test.options.mode !== 'todo' && result.note && patterns?.some(pattern => pattern.test(result.note))) continue
        console.error('[product-skip-policy]', module.relativeModuleId, test.fullName,
          test.options.mode === 'todo' ? 'todo' : result.note || 'no skip reason stated')
        process.exitCode ||= 1
      }
    }
  }
}
