import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Preview,
  Section,
  Text,
} from '@react-email/components'

export interface ConnectionUnreachableEmailProps {
  organizationName: string
  connections: Array<{ name: string; environment: string; since: Date }>
  suspendsAt: Date
  suspendAfterDays: number
  settingsUrl: string
}

/** No time zone is stored for anybody. */
function formatDate(date: Date, withTime = false): string {
  const text = date.toLocaleString('en-US', {
    dateStyle: 'long',
    ...(withTime ? { timeStyle: 'short' } : {}),
    timeZone: 'UTC',
  })
  return withTime ? `${text} UTC` : text
}

export function ConnectionUnreachableEmail(props: ConnectionUnreachableEmailProps) {
  const { connections, suspendAfterDays: days } = props
  const one = connections.length === 1
  const deadline = `${days} ${days === 1 ? 'day' : 'days'}`
  const title = one
    ? `We cannot reach ${connections[0].name}`
    : `We cannot reach ${connections.length} of your connections`

  return (
    <Html lang="en">
      <Head>
        <title>{title}</title>
        {/* Dark by design, so that mail programs do not invert it. */}
        <meta name="color-scheme" content="dark" />
        <meta name="supported-color-schemes" content="dark" />
        <style>{`
          :root { color-scheme: dark; supported-color-schemes: dark; }
          @media (max-width: 480px) {
            .outer { padding: 12px 8px !important; }
            .inner { padding: 24px 16px !important; }
          }
        `}</style>
      </Head>
      <Preview>{`Durabull will suspend ${one ? 'it' : 'them'} in ${deadline} unless Redis answers again.`}</Preview>
      <Body style={main} className="outer">
        <Container style={container} className="inner">
          <Text style={brand}>Durabull</Text>
          <Heading style={heading}>{title}</Heading>
          <Text style={row}>
            Redis has not answered for more than a day, so Durabull has no current data and cannot
            check your alert rules.
          </Text>

          <Section style={card}>
            {connections.map((connection) => (
              <Text key={`${connection.environment}/${connection.name}`} style={row}>
                <span style={strong}>{connection.name}</span> ({connection.environment}):
                unreachable since {formatDate(connection.since, true)}
              </Text>
            ))}
          </Section>

          <Text style={row}>
            If Redis answers again, there is nothing to do. Otherwise Durabull will{' '}
            <span style={strong}>
              suspend {one ? 'this connection' : 'these connections'} in {deadline}, on{' '}
              {formatDate(props.suspendsAt)}
            </span>
            . Polling, analytics and alerts stop then, until you reconnect. Your settings, alert
            rules and history are kept.
          </Text>
          <Text style={row}>
            Check that Redis is running, that its address and password are still correct, and that
            its firewall lets Durabull in. If you no longer need the connection, delete it.
          </Text>

          <Section style={buttonSection}>
            <Button style={primaryButton} href={props.settingsUrl}>
              Review connections
            </Button>
          </Section>

          <Text style={footer}>You get this as an owner or admin of {props.organizationName}.</Text>
        </Container>
      </Body>
    </Html>
  )
}

const main = {
  backgroundColor: '#0a0a0a',
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  padding: '40px 20px',
}

const container = {
  backgroundColor: '#171717',
  margin: '0 auto',
  padding: '36px 30px',
  borderRadius: '14px',
  maxWidth: '560px',
  border: '1px solid #262626',
}

const brand = { color: '#10b981', fontSize: '14px', fontWeight: '700' as const, margin: '0 0 16px' }

const heading = {
  color: '#fafafa',
  fontSize: '22px',
  lineHeight: '1.3',
  fontWeight: '600' as const,
  margin: '0 0 14px',
  overflowWrap: 'anywhere' as const,
}

const card = {
  backgroundColor: '#262626',
  borderRadius: '12px',
  padding: '18px',
  marginBottom: '16px',
  border: '1px solid #404040',
}

const row = {
  color: '#d4d4d4',
  fontSize: '14px',
  lineHeight: '1.5',
  margin: '0 0 6px',
  overflowWrap: 'anywhere' as const,
}

const strong = { color: '#fafafa', fontWeight: '600' as const }
const buttonSection = { textAlign: 'center' as const, margin: '20px 0' }

const primaryButton = {
  display: 'inline-block',
  padding: '12px 30px',
  backgroundColor: '#10b981',
  color: '#022c22',
  fontSize: '15px',
  fontWeight: '700' as const,
  textDecoration: 'none',
  borderRadius: '8px',
}

const footer = {
  color: '#a3a3a3',
  fontSize: '12px',
  lineHeight: '1.6',
  textAlign: 'center' as const,
  marginTop: '22px',
  overflowWrap: 'anywhere' as const,
}

export default ConnectionUnreachableEmail
