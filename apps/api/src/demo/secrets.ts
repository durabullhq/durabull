import { createHash, randomBytes } from 'node:crypto'

/** For tokens and passwords that are made up here: 256 random bits, safe in a cookie or header. */
export const createSecret = () => randomBytes(32).toString('base64url')

/** Enough for `createSecret`, and too weak for a password that a person chose. */
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
