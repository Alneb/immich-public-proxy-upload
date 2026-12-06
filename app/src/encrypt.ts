import crypto from 'crypto'

interface EncryptedPayload {
  iv: string; // Initialization Vector (IV)
  cr: string; // Encrypted data
  at?: string; // [FORK] GCM authentication tag
}

// Generate a random 256-bit key on startup
const key = crypto.randomBytes(32)

/*
  [FORK] A1: AES-256-GCM, not AES-256-CBC.

  Upstream used CBC with no authentication tag, which makes the ciphertext
  MALLEABLE: anyone holding the cookie can flip bits in the plaintext at
  predictable positions without the server noticing. In this particular usage
  that was hard to exploit - the key is per-process and never leaves it, and a
  mangled payload still has to parse as JSON and yield a password Immich then
  accepts - but "hard to exploit" is a much weaker property than "detected",
  and it costs nothing to have the latter.

  GCM gives authenticated encryption: any modification fails the tag check and
  decryption returns '' exactly as a malformed payload already did. The
  12-byte IV is the GCM standard (a 16-byte one forces an extra GHASH step for
  no benefit).

  Payloads written by an older build have no `at` field and are rejected rather
  than decrypted. That logs everyone out once on upgrade, which is already true
  on every restart - the key is regenerated per process - so it changes nothing
  an operator could notice.
*/
const algorithm = 'aes-256-gcm'
const IV_BYTES = 12

/**
 * Encrypt text data for storing in the session cookie
 */
export function encrypt (text: string): EncryptedPayload {
  try {
    const ivBuf = crypto.randomBytes(IV_BYTES)
    const cipher = crypto.createCipheriv(algorithm, key, ivBuf)
    let encrypted = cipher.update(text, 'utf8', 'hex')
    encrypted += cipher.final('hex')
    return {
      iv: ivBuf.toString('hex'),
      cr: encrypted,
      at: cipher.getAuthTag().toString('hex')
    }
  } catch (e) { }

  return {
    cr: '',
    iv: '',
    at: ''
  }
}

/**
 * Decrypt data which was stored in the session cookie.
 *
 * Returns '' for anything that fails - malformed, truncated, or tampered with.
 * Callers already treat '' as "no valid session", so authentication failures
 * need no new handling path.
 */
export function decrypt (payload: EncryptedPayload): string {
  try {
    // No tag means either a pre-GCM payload or a stripped one. Both are
    // unauthenticated, and accepting either would reintroduce exactly the
    // malleability this change removes.
    if (!payload.at) return ''
    const decipher = crypto.createDecipheriv(algorithm, key, Buffer.from(payload.iv, 'hex'))
    decipher.setAuthTag(Buffer.from(payload.at, 'hex'))
    let decrypted = decipher.update(payload.cr, 'hex', 'utf8')
    // final() is where the tag is verified; it throws on any modification.
    decrypted += decipher.final('utf8')
    return decrypted
  } catch (e) { }
  return ''
}
