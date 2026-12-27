import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { describeActivity } from '../activity/middleware'
import { requireFeature } from '../billing/entitlements'
import {
  FINGERPRINT_LENGTH,
  getFailedJobGroups,
  MAX_EXAMINED_JOBS,
  retryFailures,
} from '../lib/failed-job-groups'
import { getQueueFromContext } from '../lib/queue-context'

/** From the listing the person confirmed: other failures are not part of the request. */
const RETRY_SCHEMA = z
  .object({
    failures: z
      .array(z.string().regex(new RegExp(`^[\\w-]{${FINGERPRINT_LENGTH}}$`)))
      .min(1)
      .max(MAX_EXAMINED_JOBS),
    oldest: z.number().finite(),
    newest: z.number().finite(),
  })
  .refine(({ newest, oldest }) => newest >= oldest, 'newest must not be before oldest')

const app = new Hono()
  .get('/:queueName/failed-groups', async (c) => {
    const queue = await getQueueFromContext(c, c.req.param('queueName'))
    return c.json(await getFailedJobGroups(queue))
  })
  .post('/:queueName/failed-groups/retry', zValidator('json', RETRY_SCHEMA), async (c) => {
    const request = c.req.valid('json')
    // The rule of the other retry routes: one job on every plan, many at once is bulk recovery.
    if (new Set(request.failures).size > 1) {
      await requireFeature(c.get('organizationId')!, 'jobs.bulk_recovery')
    }
    const queue = await getQueueFromContext(c, c.req.param('queueName'))
    const result = await retryFailures(queue, request)
    describeActivity(c, {
      count: result.retried,
      detail: {
        statuses: ['failed'],
        failed: result.failed || undefined,
        unfinished: result.unconfirmed + result.remaining || undefined,
      },
    })
    return c.json(result)
  })

export default app
