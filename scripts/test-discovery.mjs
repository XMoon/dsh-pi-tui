/** Static ordinary test scan for production-read and fixed-wait policy.
 * Execution discovery belongs exclusively to vitest.config.ts.
 */
import { globSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

export function discoverOrdinaryTestFiles(testRoot) {
  const found = new Set()
  for (const suffix of ['.vitest.ts', '.vitest.mjs']) {
    for (const absolute of globSync(join(testRoot, '**', `*${suffix}`), { nodir: true })) {
      const rel = relative(testRoot, absolute).split(sep).join('/')
      if (rel.split('/').slice(0, -1).some(segment => ['support', 'fixtures', 'compat'].includes(segment))) continue
      if (/^integration\/split-(?:process|upgrade)\//u.test(rel)) continue
      found.add(rel)
    }
  }
  return [...found].sort()
}
