/**
 * The dashboard about whether the demo leads to signups (docs/demo-analytics.md).
 *
 *   POSTHOG_PERSONAL_API_KEY=... bun posthog:demo-dashboard [--check] [--project <id>]
 *
 * Can be run again after a change here: it updates what it created and deletes nothing.
 */
import {
  AnalyticsEvents as Events,
  AnalyticsProperties as Properties,
} from '@durabull/analytics/events'
import {
  type DashboardDefinition,
  type InsightDefinition,
  syncDashboard,
} from './posthog-dashboard'

type Filter = { key: string; value: string[]; operator: 'exact'; type: 'event' }
type Step = Record<string, unknown>

const is = (key: string, value: string): Filter => ({
  key,
  value: [value],
  operator: 'exact',
  type: 'event',
})
const event = (name: string, label: string, more: Step = {}): Step => ({
  kind: 'EventsNode',
  event: name,
  name,
  custom_name: label,
  ...more,
})
const PEOPLE = { math: 'dau' }

const trend = (
  series: Step[],
  filter: Record<string, unknown>,
  more = {}
): InsightDefinition['query'] => ({
  kind: 'InsightVizNode',
  source: {
    kind: 'TrendsQuery',
    dateRange: { date_from: '-30d' },
    interval: 'day',
    series,
    trendsFilter: { showLegend: true, ...filter },
    ...more,
  },
})
const by = (property: string) => ({
  breakdownFilter: { breakdown_type: 'event', breakdown: property },
})
const funnel = (
  series: Step[],
  more: Record<string, unknown> = {},
  filter = {}
): InsightDefinition['query'] => ({
  kind: 'InsightVizNode',
  source: {
    kind: 'FunnelsQuery',
    dateRange: { date_from: '-30d' },
    series,
    funnelsFilter: {
      funnelVizType: 'steps',
      funnelOrderType: 'ordered',
      funnelWindowInterval: 30,
      funnelWindowIntervalUnit: 'day',
      ...filter,
    },
    ...more,
  },
})
const sql = (
  query: string,
  from: string,
  view: Record<string, unknown> = {}
): InsightDefinition['query'] => ({
  kind: 'DataVisualizationNode',
  source: {
    kind: 'HogQLQuery',
    query: query.trim(),
    filters: { dateRange: { date_from: from } },
  },
  ...view,
})

const HOME = `event = '$pageview' AND properties.surface = 'docs' AND properties.$pathname = '/'`
const SIGNED_UP = `event = '${Events.USER_CREATED}'`
const LIVE = `event = '${Events.DEMO_VISIT_STARTED}'`
/** Also what people get who wanted a live one and were turned away. */
const BROWSER = `(event = '${Events.DEMO_OPENED}' AND properties.${Properties.DEMO_KIND} = 'browser' OR event = '${Events.DEMO_VISIT_REFUSED}')`
const CONNECTED = `event = '${Events.CONNECTION_CREATED}' AND toString(properties.success) = 'true'`
const PAID = `event = '${Events.USER_CHECKOUT_COMPLETED}'`

/** `minIf` answers 1970 for something that never happened, so it has to be counted as well. */
const beforeSignup = (condition: string) =>
  `countIf(${condition}) > 0 AND (countIf(${SIGNED_UP}) = 0 OR minIf(timestamp, ${condition}) < minIf(timestamp, ${SIGNED_UP}))`
/** Whoever had an account already cannot sign up, and would make any rate look worse. */
const COULD_SIGN_UP = `(countIf(${SIGNED_UP}) > 0 OR person_id NOT IN (SELECT id FROM persons WHERE isNotNull(properties.email)))`

const comparison = `
SELECT
  multiIf(used_live, 'Live demo', used_browser, 'Browser demo', 'No demo') AS before_signup,
  count() AS visitors,
  countIf(signed_up) AS signups,
  round(100 * countIf(signed_up) / count(), 2) AS signup_rate,
  countIf(signed_up AND connected) AS connected_redis,
  countIf(signed_up AND paid) AS started_plan
FROM (
  SELECT
    person_id,
    countIf(${SIGNED_UP}) > 0 AS signed_up,
    ${beforeSignup(LIVE)} AS used_live,
    ${beforeSignup(BROWSER)} AS used_browser,
    countIf(${CONNECTED}) > 0 AS connected,
    countIf(${PAID}) > 0 AS paid
  FROM events
  WHERE event IN ('$pageview', '${Events.USER_CREATED}', '${Events.DEMO_VISIT_STARTED}', '${Events.DEMO_OPENED}', '${Events.DEMO_VISIT_REFUSED}', '${Events.CONNECTION_CREATED}', '${Events.USER_CHECKOUT_COMPLETED}')
    AND {filters}
  GROUP BY person_id
  HAVING countIf(${HOME}) > 0 AND ${COULD_SIGN_UP}
)
GROUP BY before_signup
ORDER BY signup_rate DESC`

const signupsByWeek = `
SELECT
  toStartOfWeek(signed_up_at) AS week,
  countIf(used_live) AS after_live_demo,
  countIf(used_browser AND NOT used_live) AS after_browser_demo,
  countIf(NOT used_browser AND NOT used_live) AS without_demo
FROM (
  SELECT
    person_id,
    minIf(timestamp, ${SIGNED_UP}) AS signed_up_at,
    ${beforeSignup(LIVE)} AS used_live,
    ${beforeSignup(BROWSER)} AS used_browser
  FROM events
  WHERE event IN ('${Events.USER_CREATED}', '${Events.DEMO_VISIT_STARTED}', '${Events.DEMO_OPENED}', '${Events.DEMO_VISIT_REFUSED}')
    AND {filters}
  GROUP BY person_id
  HAVING countIf(${SIGNED_UP}) > 0
)
GROUP BY week
ORDER BY week`

const byEngagement = `
SELECT
  multiIf(minutes < 1, '1: under 1 minute', minutes < 5, '2: 1 to 5 minutes', minutes < 15, '3: 5 to 15 minutes', '4: 15 minutes or more') AS time_in_demo,
  count() AS visitors,
  countIf(signed_up) AS signups,
  round(100 * countIf(signed_up) / count(), 2) AS signup_rate
FROM (
  SELECT
    person_id,
    maxIf(toFloat(properties.${Properties.DEMO_ENGAGED_MINUTES}), event = '${Events.DEMO_VISIT_ENDED}') AS minutes,
    countIf(${SIGNED_UP}) > 0 AS signed_up
  FROM events
  WHERE event IN ('${Events.USER_CREATED}', '${Events.DEMO_VISIT_STARTED}', '${Events.DEMO_VISIT_ENDED}')
    AND {filters}
  GROUP BY person_id
  HAVING ${beforeSignup(LIVE)}
    AND countIf(event = '${Events.DEMO_VISIT_ENDED}') > 0
    AND ${COULD_SIGN_UP}
)
GROUP BY time_in_demo
ORDER BY time_in_demo`

const started = event(Events.DEMO_VISIT_STARTED, 'Started a live demo')
const signedUp = event(Events.USER_CREATED, 'Signed up')
const inDemo = { properties: [is(Properties.SURFACE, 'demo')] }

export const demoDashboard: DashboardDefinition = {
  name: 'Demo to signup',
  description:
    'Does the demo lead to signups, and is the live one worth keeping? People who try a demo were more interested to begin with, so compare the live demo with the browser demo rather than with no demo.',
  insights: [
    {
      name: 'Demo to signup: signup rate with and without a demo',
      description:
        'New visitors of the home page in the last 30 days, by the demo they used before signing up. Whoever had an account already is left out.',
      query: sql(comparison, '-30d'),
    },
    {
      name: 'Demo to signup: from the home page to a connected Redis',
      description: 'People, in this order, within 30 days.',
      query: funnel([
        event('$pageview', 'Saw the home page', {
          properties: [is(Properties.SURFACE, 'docs'), is('$pathname', '/')],
        }),
        started,
        signedUp,
        event(Events.CONNECTION_CREATED, 'Connected a Redis', {
          properties: [is(Properties.SUCCESS, 'true')],
        }),
      ]),
    },
    {
      name: 'Demo to signup: signups per week',
      description:
        'All signups, by the demo that came before. Demos before this period do not count.',
      query: sql(signupsByWeek, '-90d', {
        display: 'ActionsStackedBar',
        chartSettings: {
          xAxis: { column: 'week' },
          yAxis: [
            ['after_live_demo', 'After a live demo'],
            ['after_browser_demo', 'After the browser demo'],
            ['without_demo', 'Without a demo'],
          ].map(([column, label]) => ({ column, settings: { display: { label } } })),
          showLegend: true,
        },
      }),
    },
    {
      name: 'Demo to signup: conversion of live demos over time',
      description:
        'Share of the people who started a live demo that week and signed up within 30 days. The last weeks still rise.',
      query: funnel(
        [started, signedUp],
        { dateRange: { date_from: '-90d' }, interval: 'week' },
        { funnelVizType: 'trends' }
      ),
    },
    {
      name: 'Demo to signup: signup rate by time spent in the demo',
      description:
        'If the demo itself convinces people, more time in it should mean more signups. Longest visit of each person.',
      query: sql(byEngagement, '-90d'),
    },
    {
      name: 'Demo to signup: time from the demo to the signup',
      description: 'How long people take who sign up after a live demo.',
      query: funnel(
        [started, signedUp],
        { dateRange: { date_from: '-90d' } },
        { funnelVizType: 'time_to_convert' }
      ),
    },
    {
      name: 'Demo: visits per day',
      description: 'Live demo accounts that were lent, and the people who used them.',
      query: trend(
        [
          event(Events.DEMO_VISIT_STARTED, 'Visits', { math: 'total' }),
          event(Events.DEMO_VISIT_STARTED, 'People', PEOPLE),
        ],
        { display: 'ActionsLineGraph' }
      ),
    },
    {
      name: 'Demo: turned away',
      description:
        'Visits that got the browser demo instead. Many with the reason "full" mean that more accounts would pay off.',
      query: trend(
        [event(Events.DEMO_VISIT_REFUSED, 'Turned away', { math: 'total' })],
        { display: 'ActionsBar' },
        by(Properties.DEMO_REASON)
      ),
    },
    {
      name: 'Demo: minutes until the last activity',
      description: 'Median and average per visit.',
      query: trend(
        ['median', 'avg'].map((math) =>
          event(Events.DEMO_VISIT_ENDED, math === 'median' ? 'Median' : 'Average', {
            math,
            math_property: Properties.DEMO_ENGAGED_MINUTES,
          })
        ),
        { display: 'ActionsLineGraph' }
      ),
    },
    {
      name: 'Demo: what people do',
      description: 'People per action in a live demo.',
      query: trend(
        [event(Events.DEMO_ACTION, 'People', PEOPLE)],
        { display: 'ActionsBarValue' },
        by(Properties.DEMO_ACTION)
      ),
    },
    {
      name: 'Demo: which pages people open',
      description: 'People per page of a live demo.',
      query: trend(
        [event('$pageview', 'People', { ...PEOPLE, ...inDemo })],
        { display: 'ActionsBarValue' },
        by('path')
      ),
    },
    {
      name: 'Demo: who connects an agent',
      description:
        'Visits by whether the visitor created a token for their own agent, and used it.',
      query: trend(
        [event(Events.DEMO_VISIT_ENDED, 'Visits', { math: 'total' })],
        { display: 'ActionsPie' },
        by(Properties.DEMO_AGENT)
      ),
    },
    {
      name: 'Demo: clicks on "Create a free account"',
      description: 'People who clicked, by where the button was.',
      query: trend(
        [event(Events.DEMO_SIGNUP_CLICKED, 'People', PEOPLE)],
        { display: 'ActionsBar' },
        by(Properties.DEMO_PLACEMENT)
      ),
    },
    {
      name: 'Demo: how visits end',
      description: 'Visits by reason.',
      query: trend(
        [event(Events.DEMO_VISIT_ENDED, 'Visits', { math: 'total' })],
        { display: 'ActionsPie' },
        by(Properties.DEMO_REASON)
      ),
    },
    {
      name: 'Demo: visits that can be linked to a signup',
      description:
        'Visits without a PostHog cookie, because of an ad blocker for example, are counted but cannot be linked. If there are many, the real signup rate is higher.',
      query: trend(
        [event(Events.DEMO_VISIT_STARTED, 'Visits', { math: 'total' })],
        { display: 'ActionsPie' },
        by(Properties.DEMO_LINKED)
      ),
    },
  ],
}

/** The site tells every browser which project it reports to. */
async function readProjectToken(): Promise<string> {
  const response = await fetch('https://durabull.io/api/site-config')
  const { posthogKey } = (await response.json()) as { posthogKey?: string | null }
  if (!posthogKey) throw new Error('durabull.io does not report to PostHog')
  return posthogKey
}

if (import.meta.main) {
  const { POSTHOG_PERSONAL_API_KEY: personalApiKey } = process.env
  if (!personalApiKey) {
    console.error(
      'Set POSTHOG_PERSONAL_API_KEY. docs/demo-analytics.md says which scopes it needs.'
    )
    process.exit(1)
  }
  const at = process.argv.indexOf('--project')
  try {
    const { url } = await syncDashboard(demoDashboard, {
      personalApiKey,
      projectToken: await readProjectToken(),
      projectId: at > 0 ? process.argv[at + 1] : undefined,
      checkOnly: process.argv.includes('--check'),
    })
    console.log(url ?? 'Every query works. Nothing was changed.')
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
