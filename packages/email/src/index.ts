import { env } from '@durabull/env'
import { render } from '@react-email/components'
import { getResendClient, isEmailConfigured } from './client'
import { AlertEmail, type AlertEmailProps } from './templates/alert'
import { InviteEmail, type InviteEmailProps } from './templates/invite'
import { WeeklySummaryEmail, type WeeklySummaryEmailProps } from './templates/weekly-summary'

/**
 * Options for configuring email sending.
 */
export interface EmailOptions {
  /** Base URL of the application (e.g., https://durabull.io) */
  baseUrl: string
}

/**
 * Data passed from better-auth's organization plugin when an invitation is created.
 * This matches the type expected by the plugin's sendInvitationEmail callback.
 */
export interface InvitationEmailData {
  id: string
  email: string
  role: string
  organization: {
    id: string
    name: string
    slug: string
    createdAt: Date
    logo?: string | null
    metadata?: unknown
  }
  invitation: {
    id: string
    organizationId: string
    email: string
    role: string
    status: string
    expiresAt: Date
    inviterId: string
    teamId?: string | null
  }
  inviter: {
    id: string
    userId: string
    organizationId: string
    role: string
    createdAt: Date
    user: {
      id: string
      name: string
      email: string
      image?: string | null
    }
  }
}

export type { AlertEmailProps }

export async function sendAlertNotificationEmail(
  data: AlertEmailProps & { to: string }
): Promise<void> {
  if (!isEmailConfigured()) {
    console.warn('[email] RESEND_API_KEY not configured, skipping alert email')
    return
  }

  const { to, ...props } = data
  const html = await render(AlertEmail(props))
  const text = await render(AlertEmail(props), { plainText: true })
  const resend = getResendClient()

  const { error } = await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    subject: `Alert: ${props.summary}`,
    html,
    text,
  })

  if (error) {
    console.error('[email] Failed to send alert email:', error)
    throw new Error(`Failed to send alert email: ${error.message}`)
  }

  console.log(`[email] Alert email sent to ${to}`)
}

/**
 * Create the sendInvitationEmail function with the given options.
 * This is designed to be passed to better-auth's organization plugin.
 */
export function createInvitationEmailSender(options: EmailOptions) {
  return async function sendInvitationEmail(data: InvitationEmailData): Promise<void> {
    // Skip if email is not configured
    if (!isEmailConfigured()) {
      console.warn('[email] RESEND_API_KEY not configured, skipping invitation email')
      return
    }

    // Use the invitation ID for the dedicated invite acceptance page
    const inviteLink = `${options.baseUrl}/invite/${data.id}`

    const emailProps: InviteEmailProps = {
      recipientEmail: data.email,
      inviterName: data.inviter.user.name,
      inviterEmail: data.inviter.user.email,
      organizationName: data.organization.name,
      inviteLink,
      role: data.role,
      expiresAt: data.invitation.expiresAt,
    }

    // Render the React Email template to HTML and plain text
    const html = await render(InviteEmail(emailProps))
    const text = await render(InviteEmail(emailProps), { plainText: true })

    const resend = getResendClient()

    const { error } = await resend.emails.send({
      from: env.EMAIL_FROM,
      to: data.email,
      subject: `You've been invited to join ${data.organization.name} on Durabull`,
      html,
      text,
    })

    if (error) {
      console.error('[email] Failed to send invitation email:', error)
      throw new Error(`Failed to send invitation email: ${error.message}`)
    }

    console.log(`[email] Invitation email sent to ${data.email}`)
  }
}

/** What became of an email, as far as the sender can know. */
export type EmailOutcome =
  | 'sent'
  /** Over the provider's requests per second. Not accepted. */
  | 'rate_limited'
  /** The account's emails for the day or month are used up. Not accepted. */
  | 'quota_exceeded'
  /** Rejected, or no clear answer, in which case it may still arrive. */
  | 'failed'

const SEND_TIMEOUT_MS = 15_000

export async function renderWeeklySummaryEmail(props: WeeklySummaryEmailProps) {
  return {
    html: await render(WeeklySummaryEmail(props)),
    text: await render(WeeklySummaryEmail(props), { plainText: true }),
  }
}

/** Never throws, and logs neither the address nor the provider's text, which can contain it. */
export async function sendWeeklySummaryEmail({
  to,
  subject,
  ...props
}: WeeklySummaryEmailProps & { to: string; subject: string }): Promise<EmailOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const { html, text } = await renderWeeklySummaryEmail(props)
    const { error } = await Promise.race([
      getResendClient().emails.send({
        from: env.EMAIL_FROM,
        to,
        subject,
        html,
        text,
        // Mail programs show their own unsubscribe button and send a POST (RFC 8058).
        headers: {
          'List-Unsubscribe': `<${props.unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), SEND_TIMEOUT_MS)
      }),
    ])
    if (!error) return 'sent'
    // The provider has more error names than its types.
    const name: string = error.name
    console.error(`[email] The provider refused a weekly summary: ${name}`)
    if (name === 'rate_limit_exceeded') return 'rate_limited'
    if (/quota_exceeded$/.test(name)) return 'quota_exceeded'
    return 'failed'
  } catch (error) {
    const reason = error instanceof Error && error.message === 'timeout' ? 'timeout' : 'error'
    console.error(`[email] Sending a weekly summary failed: ${reason}`)
    return 'failed'
  } finally {
    clearTimeout(timer)
  }
}

// Re-export utilities
export { isEmailConfigured } from './client'
export type { InviteEmailProps } from './templates/invite'
export type { WeeklySummaryEmailProps } from './templates/weekly-summary'
