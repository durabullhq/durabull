import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Link,
  Preview,
  Section,
  Text,
} from '@react-email/components'

export interface WeeklySummaryEmailProps {
  organizationName: string
  /** "December 14 – 20, 2026 (UTC)" */
  week: string
  /** "in the last 24 hours" when history does not reach back a week. Null for the full week. */
  shortPeriod: string | null
  /** Null means not known. */
  processed: { count: number; atLeast: boolean } | null
  failureRate: number | null
  /** Why there is no failure rate: nothing ran, or it could not be counted. */
  nothingFinished: boolean
  /** No queue could be read in the whole period, so not even failures were seen or not seen. */
  nothingRead: boolean
  /** Undefined when a comparison makes no sense, null when it is not known. */
  previousFailureRate?: number | null
  worstQueues: Array<{
    name: string
    connectionName: string
    url: string
    failed: number
    failureRate: number | null
  }>
  longestWait:
    | { state: 'none' | 'unknown' }
    | { state: 'known'; seconds: number; name: string; connectionName: string; url: string }
  incidents: { opened: number; resolved: number; open: number }
  /** What the numbers leave out. */
  notes: string[]
  analyticsUrl: string
  incidentsUrl: string
  settingsUrl: string
  unsubscribeUrl: string
}

const NOT_KNOWN = 'not known'
const count = (value: number) => value.toLocaleString('en-US')

/** Never rounds a failure away to 0%, or a success to 100%. */
export function formatRate(rate: number): string {
  if (rate === 0 || rate === 1) return `${rate * 100}%`
  const percent = rate * 100
  if (percent < 0.01) return '<0.01%'
  if (percent > 99.9) return '>99.9%'
  return `${percent.toFixed(percent < 1 ? 2 : 1).replace(/\.?0+$/, '')}%`
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${hours / 24} d`
}

function failureRateText(props: WeeklySummaryEmailProps): string {
  if (props.failureRate === null) return props.nothingFinished ? 'no finished jobs' : NOT_KNOWN
  const before = props.previousFailureRate
  if (before === undefined) return formatRate(props.failureRate)
  return `${formatRate(props.failureRate)} (week before: ${before === null ? NOT_KNOWN : formatRate(before)})`
}

export function WeeklySummaryEmail(props: WeeklySummaryEmailProps) {
  const { processed, worstQueues, longestWait, incidents, shortPeriod } = props
  const period = shortPeriod ?? 'last week'
  const processedText = processed
    ? `${processed.atLeast ? 'at least ' : ''}${count(processed.count)}`
    : NOT_KNOWN
  const failuresKnown = processed !== null && !processed.atLeast

  return (
    <Html lang="en">
      <Head>
        <title>{`Weekly summary for ${props.organizationName}`}</title>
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
      <Preview>{`Jobs processed ${period}: ${processedText}. Incidents opened last week: ${count(incidents.opened)}.`}</Preview>
      <Body style={main} className="outer">
        <Container style={container} className="inner">
          <Text style={brand}>Durabull</Text>
          <Heading style={heading}>{props.organizationName}: your week</Heading>
          <Text style={subheading}>{props.week}</Text>

          <Section style={card}>
            <Text style={cardHeading}>Jobs {period}</Text>
            <Text style={row}>
              Processed: <span style={strong}>{processedText}</span>
            </Text>
            <Text style={row}>
              Failure rate: <span style={strong}>{failureRateText(props)}</span>
            </Text>
            <Text style={row}>
              Longest wait:{' '}
              {longestWait.state === 'known' ? (
                <>
                  <span style={strong}>{formatDuration(longestWait.seconds)}</span> in{' '}
                  <Link href={longestWait.url} style={link}>
                    {longestWait.name}
                  </Link>{' '}
                  ({longestWait.connectionName})
                </>
              ) : (
                <span style={strong}>
                  {longestWait.state === 'none' ? 'no backlog seen' : NOT_KNOWN}
                </span>
              )}
            </Text>
          </Section>

          <Section style={card}>
            <Text style={cardHeading}>Most failed jobs {period}</Text>
            {worstQueues.map((queue) => (
              <Text key={queue.url + queue.name} style={row}>
                <Link href={queue.url} style={link}>
                  {queue.name}
                </Link>{' '}
                ({queue.connectionName}):{' '}
                <span style={strong}>
                  {queue.failureRate === null
                    ? `at least ${count(queue.failed)} failed`
                    : `${count(queue.failed)} failed, ${formatRate(queue.failureRate)}`}
                </span>
              </Text>
            ))}
            {worstQueues.length === 0 ? (
              <Text style={row}>
                {failuresKnown
                  ? 'No failed jobs.'
                  : props.nothingRead
                    ? 'Not known.'
                    : 'No failed jobs seen, but not all were counted.'}
              </Text>
            ) : null}
          </Section>

          <Section style={card}>
            <Text style={cardHeading}>Incidents last week</Text>
            <Text style={row}>
              Opened: <span style={strong}>{count(incidents.opened)}</span>
            </Text>
            <Text style={row}>
              Resolved: <span style={strong}>{count(incidents.resolved)}</span>
            </Text>
            <Text style={row}>
              Open now: <span style={strong}>{count(incidents.open)}</span>
            </Text>
            <Text style={row}>
              <Link href={props.incidentsUrl} style={link}>
                View incidents
              </Link>
            </Text>
          </Section>

          {props.notes.map((note) => (
            <Text key={note} style={noteText}>
              {note}
            </Text>
          ))}

          <Section style={buttonSection}>
            <Button style={primaryButton} href={props.analyticsUrl}>
              Open Durabull
            </Button>
          </Section>

          <Text style={footer}>
            You get this on Mondays as an owner or admin of {props.organizationName}.{' '}
            <Link href={props.unsubscribeUrl} style={footerLink}>
              Unsubscribe
            </Link>{' '}
            or{' '}
            <Link href={props.settingsUrl} style={footerLink}>
              change it in settings
            </Link>
            . Alert emails are not affected.
          </Text>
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
  margin: '0 0 6px',
  overflowWrap: 'anywhere' as const,
}

const subheading = { color: '#a3a3a3', fontSize: '14px', margin: '0 0 20px' }

const card = {
  backgroundColor: '#262626',
  borderRadius: '12px',
  padding: '18px',
  marginBottom: '16px',
  border: '1px solid #404040',
}

const cardHeading = {
  color: '#fafafa',
  fontSize: '14px',
  margin: '0 0 10px',
  fontWeight: '600' as const,
}

const row = {
  color: '#d4d4d4',
  fontSize: '14px',
  lineHeight: '1.5',
  margin: '0 0 6px',
  overflowWrap: 'anywhere' as const,
}

const strong = { color: '#fafafa', fontWeight: '600' as const }
const link = { color: '#34d399', textDecoration: 'underline' }
const noteText = { color: '#a3a3a3', fontSize: '13px', lineHeight: '1.5', margin: '0 0 8px' }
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

const footerLink = { color: '#a3a3a3', textDecoration: 'underline' }

export default WeeklySummaryEmail
