import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from '@durabull/env'
import { closeDb, getDb } from './client'
import { alertDestination } from './schemas/alert-destination/schema'
import { organization } from './schemas/organization/schema'
import {
  decryptSecret,
  encryptSecret,
  isSecretEncrypted,
  maskSecretPreview,
} from './secret-encryption'
import { verifySecretEncryptionKeyParity } from './secret-encryption-parity'

const mutableEnv = env as {
  DURABULL_SECRET_ENCRYPTION_KEY?: string
  DATABASE_URL?: string
  DURABULL_PGLITE_DIR?: string
}
const originalKey = mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY
const originalDbUrl = mutableEnv.DATABASE_URL
const originalPgliteDir = mutableEnv.DURABULL_PGLITE_DIR
const originalProcessPgliteDir = process.env.DURABULL_PGLITE_DIR

describe('secret encryption', () => {
  afterEach(() => {
    mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY = originalKey
  })

  it('encrypts and decrypts secrets without storing plaintext', () => {
    mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

    const encrypted = encryptSecret('linear_oauth_access_token')

    expect(isSecretEncrypted(encrypted)).toBe(true)
    expect(encrypted).not.toContain('linear_oauth_access_token')
    expect(decryptSecret(encrypted)).toBe('linear_oauth_access_token')
  })

  it('creates a safe key preview', () => {
    expect(maskSecretPreview('linear_oauth_access_token_1234567890')).toBe('line…7890')
  })

  it('verifySecretEncryptionKeyParity passes on matching key and fails closed on mismatched key', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'durabull-secret-parity-'))
    try {
      await closeDb()
      mutableEnv.DATABASE_URL = undefined
      mutableEnv.DURABULL_PGLITE_DIR = tempDir
      process.env.DURABULL_PGLITE_DIR = tempDir
      mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY =
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

      const db = await getDb()
      await expect(verifySecretEncryptionKeyParity()).resolves.toBeUndefined()

      const now = new Date()
      await db.insert(organization).values({
        id: 'org-secret-parity',
        name: 'Secret Parity Org',
        slug: 'secret-parity-org',
        createdAt: now,
        updatedAt: now,
      })
      await db.insert(alertDestination).values({
        id: '11111111-1111-4111-8111-111111111111',
        organizationId: 'org-secret-parity',
        type: 'webhook',
        name: 'Parity Webhook',
        url: 'https://hooks.example.com/parity',
        encryptedSigningSecret: encryptSecret('whsec_parity_test_secret'),
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })

      await expect(verifySecretEncryptionKeyParity()).resolves.toBeUndefined()

      mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY =
        'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'
      await expect(verifySecretEncryptionKeyParity()).rejects.toThrow(
        'Failed to decrypt secret. Verify DURABULL_SECRET_ENCRYPTION_KEY.'
      )
    } finally {
      await closeDb()
      mutableEnv.DATABASE_URL = originalDbUrl
      mutableEnv.DURABULL_PGLITE_DIR = originalPgliteDir
      if (originalProcessPgliteDir === undefined) delete process.env.DURABULL_PGLITE_DIR
      else process.env.DURABULL_PGLITE_DIR = originalProcessPgliteDir
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
