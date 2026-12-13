import { existsSync, readFileSync } from 'node:fs'

/**
 * The skip REASONS this qualification accepts, as regular expressions.
 *
 * A skip is not a pass and it is not a failure: it is a case that did not
 * run. Accepting it requires knowing WHY, so the accepted reasons are a
 * committed POLICY rather than a tolerance for "some skips". The policy is
 * independent of any count — it says which reasons are legitimate in this
 * environment, not how many skips may occur.
 *
 * @returns {RegExp[]|null} the accepted patterns, or null when the caller
 *   does not classify skips.
 */
export function acceptedSkipPatterns() {
  const file = process.env.DSH_ACCEPTED_SKIPS_FILE
  if (file === undefined || file === '') return null
  if (!existsSync(file)) {
    throw new Error(`the accepted-skip policy ${file} is missing: an absent policy must not disable the check`)
  }
  const patterns = readFileSync(file, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
    .map(line => new RegExp(line, 'u'))
  if (patterns.length === 0) {
    throw new Error(`the accepted-skip policy ${file} states no reason: that would accept no skip at all, which is not a policy`)
  }
  return patterns
}
