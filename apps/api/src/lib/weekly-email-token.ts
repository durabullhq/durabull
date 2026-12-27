import { createHmac, timingSafeEqual } from 'node:crypto'
import { env } from '@durabull/env'

/** Names the one thing the signature is good for, so it can never serve as another token. */
const PURPOSE = 'durabull:weekly-email:unsubscribe:v1'

function sign(userId: string): Buffer | null {
  const secret = env.BETTER_AUTH_SECRET
  if (!secret) return null
  return createHmac('sha256', secret).update(`${PURPOSE}\n${userId}`).digest()
}

/**
 * Does not expire: an unsubscribe link has to work for as long as somebody keeps the email. All
 * it can do is turn this one email off.
 */
export function createUnsubscribeToken(userId: string): string | null {
  const signature = sign(userId)
  if (!signature) return null
  return `${Buffer.from(userId).toString('base64url')}.${signature.toString('base64url')}`
}

/** The person the token was made for, or null. */
export function readUnsubscribeToken(token: string | undefined): string | null {
  const [encodedId, encodedSignature, ...rest] = (token ?? '').split('.')
  if (!encodedId || !encodedSignature || rest.length > 0) return null
  const userId = Buffer.from(encodedId, 'base64url').toString()
  const expected = sign(userId)
  const given = Buffer.from(encodedSignature, 'base64url')
  if (!expected || given.length !== expected.length || !timingSafeEqual(given, expected))
    return null
  return userId
}
