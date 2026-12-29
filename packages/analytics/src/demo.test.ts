import { describe, expect, it } from 'bun:test'
import type { CaptureResult } from 'posthog-js'
import { toDemoEvent } from './demo'
import { AnalyticsEvents } from './events'

const send = (event: string, properties: Record<string, unknown> = {}) =>
  toDemoEvent({ uuid: 'id', event, properties } as CaptureResult)

/** What PostHog and the dashboard add to everything. */
const common = {
  token: 'phc_example',
  distinct_id: 'anonymous-1',
  $session_id: 'session-1',
  $groups: { organization: 'durabull-demo-org-abc' },
  deployment: 'cloud',
  distribution: 'cloud',
  surface: 'app',
}

describe('events of the page on the demo hostname', () => {
  it('turns every product event into one of the demo, without what a visitor typed', () => {
    const sent = send(AnalyticsEvents.REDIS_KEY_DELETED, {
      ...common,
      redis_key: 'something the visitor typed',
      success: true,
    })
    expect(sent?.event).toBe('demo_action')
    expect(sent?.properties).toEqual({
      $session_id: 'session-1',
      success: true,
      surface: 'demo',
      demo_action: 'redis_key_deleted',
      token: 'phc_example',
      distinct_id: 'anonymous-1',
    } as never)
  })

  it('leaves no product event under its own name', () => {
    const own = ['$pageview', 'demo_opened', 'demo_signup_clicked']
    for (const name of Object.values(AnalyticsEvents)) {
      expect(send(name)?.event).toBe(own.includes(name) ? name : 'demo_action')
    }
  })

  it('counts a page by its route and not by its address', () => {
    const sent = send('$pageview', {
      ...common,
      path: '/demo-abc/c/1b2c/queues/emails/jobs/42',
      search: '{"q":"typed"}',
    })
    expect(sent?.event).toBe('$pageview')
    expect(sent?.properties).toMatchObject({
      surface: 'demo',
      path: '/$orgSlug/c/$connectionId/queues/$queueName/jobs/$jobId',
    })
    for (const key of ['search', 'deployment', '$groups']) {
      expect(sent?.properties).not.toHaveProperty(key)
    }
  })

  it.each([
    '$identify',
    '$groupidentify',
    '$create_alias',
    '$set',
    '$autocapture',
    '$rageclick',
    '$snapshot',
    'an event nobody has thought of here',
  ])('never sends %s', (name) => {
    expect(send(name, common)).toBeNull()
  })

  it('leaves what a visitor typed out of every address', () => {
    const page = 'https://demo.example.com/demo-abc/c/1b2c/queues/emails/jobs/typed-id'
    const typed = {
      ...common,
      title: 'typed-title',
      $host: 'demo.example.com',
      $current_url: `${page}?name=typed-name&data=typed-data#typed-hash`,
      $pathname: '/demo-abc/c/1b2c/queues/emails/jobs/typed-id',
      $prev_pageview_pathname: '/demo-abc/c/1b2c/queues/emails/jobs/typed-id',
      $session_entry_url: 'https://example.com/pricing?q=typed-query',
      $referrer: '$direct',
    }
    for (const name of ['$pageview', '$pageleave', '$exception', 'queue_paused']) {
      const sent = send(name, typed)
      expect(JSON.stringify(sent)).not.toContain('typed-')
      expect(sent?.properties).toMatchObject({
        $current_url:
          'https://demo.example.com/$orgSlug/c/$connectionId/queues/$queueName/jobs/$jobId',
        $session_entry_url: 'https://example.com/pricing',
        $referrer: '$direct',
      })
    }
  })

  it('leaves out the id of a schedule, which a visitor chooses', () => {
    const list = '/demo-abc/c/1b2c/queues/emails/scheduled-jobs'
    const pathOf = (path: string) => send('$pageview', { ...common, path })?.properties.path
    expect(pathOf(`${list}/typed-id`)).toEndWith('/scheduled-jobs/$schedulerId')
    expect(pathOf(`${list}/new`)).toEndWith('/scheduled-jobs/new')
  })

  it('keeps the click on signing up, and errors without their message', () => {
    expect(send('demo_signup_clicked', { ...common, demo_placement: 'banner' })).toMatchObject({
      event: 'demo_signup_clicked',
      properties: { surface: 'demo', demo_placement: 'banner' },
    })
    const error = { type: 'TypeError', stacktrace: { frames: [] } }
    expect(
      send('$exception', { ...common, $exception_list: [{ ...error, value: 'No queue typed' }] })
    ).toMatchObject({
      event: '$exception',
      properties: { surface: 'demo', $exception_list: [{ ...error, value: '' }] },
    })
    expect(toDemoEvent(null)).toBeNull()
  })
})
