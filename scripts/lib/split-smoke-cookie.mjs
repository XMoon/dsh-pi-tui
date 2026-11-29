/**
 * Derive a recognized-name, signature-invalid Cookie from a real same-instance
 * credential. The official connection looks up the exact generated Cookie name
 * and verifies a base64url HMAC in the final value segment before dispatch, so
 * changing one signature character tests signature rejection rather than only
 * anonymous or unknown-name behavior.
 *
 * @module split-process/invalid-cookie
 */

const BASE64URL_CHARACTER = /^[A-Za-z0-9_-]$/u

/** Return `name=value` with one changed signature character; never echo input. */
export function withInvalidSignature(cookiePair) {
  const at = cookiePair.indexOf('=')
  if (at <= 0 || !cookiePair.startsWith('dsh-auth-')) {
    throw new Error('invalid-cookie: expected a generated connection Cookie pair')
  }
  const name = cookiePair.slice(0, at)
  const value = cookiePair.slice(at + 1)
  const parts = value.split('.')
  const signature = parts[2]
  if (parts.length !== 3 || (parts[0] !== 'v1' && parts[0] !== 'v2')
    || typeof signature !== 'string' || signature.length === 0
    || !BASE64URL_CHARACTER.test(signature[0])) {
    throw new Error('invalid-cookie: expected a signed connection Cookie value')
  }
  parts[2] = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)
  return `${name}=${parts.join('.')}`
}
