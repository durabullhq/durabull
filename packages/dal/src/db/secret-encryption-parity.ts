import { isNotNull } from 'drizzle-orm'
import { getDb } from './client'
import { alertDestination } from './schemas/alert-destination/schema'
import { linearIntegration } from './schemas/linear-integration/schema'
import { slackInstallation } from './schemas/slack-installation/schema'
import { decryptSecret } from './secret-encryption'

/**
 * Verify that the configured DURABULL_SECRET_ENCRYPTION_KEY can decrypt an
 * existing stored secret (Slack bot token, Linear OAuth token, or alert
 * destination signing secret). Fails fast on Cloud startup when a secondary or
 * Beta deployment connects to a shared PostgreSQL database with a mismatched key.
 */
export async function verifySecretEncryptionKeyParity(): Promise<void> {
  const db = await getDb()

  const [slackSample] = await db
    .select({ value: slackInstallation.encryptedBotToken })
    .from(slackInstallation)
    .limit(1)
  if (slackSample?.value) {
    decryptSecret(slackSample.value)
    return
  }

  const [linearSample] = await db
    .select({ value: linearIntegration.encryptedAccessToken })
    .from(linearIntegration)
    .limit(1)
  if (linearSample?.value) {
    decryptSecret(linearSample.value)
    return
  }

  const [destinationSample] = await db
    .select({ value: alertDestination.encryptedSigningSecret })
    .from(alertDestination)
    .where(isNotNull(alertDestination.encryptedSigningSecret))
    .limit(1)
  if (destinationSample?.value) {
    decryptSecret(destinationSample.value)
  }
}
