import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { requireFeature } from '../billing/entitlements'
import { findGroupMembers, getFailedJobGroups, retryFailedJobs } from '../lib/failed-job-groups'
import { getQueueFromContext } from '../lib/queue-context'

const RETRY_GROUP_SCHEMA = z.object({
  groupId: z.string().regex(/^[0-9a-f]{32}$/),
  // From the listing the person confirmed: failures outside it are not part of the request.
  window: z
    .object({
      newest: z.number().finite(),
      oldest: z.number().finite(),
      oldestJobId: z.string().min(1),
    })
    .refine(({ newest, oldest }) => newest >= oldest, 'newest must not be before oldest'),
})

const app = new Hono()
  .get('/:queueName/failed-groups', async (c) => {
    const queue = await getQueueFromContext(c, c.req.param('queueName'))
    return c.json(await getFailedJobGroups(queue))
  })
  .post('/:queueName/failed-groups/retry', zValidator('json', RETRY_GROUP_SCHEMA), async (c) => {
    const { groupId, window } = c.req.valid('json')
    const queue = await getQueueFromContext(c, c.req.param('queueName'))
    const members = await findGroupMembers(queue, groupId, window)
    // The rule of the other retry routes: one job on every plan, many at once is bulk recovery.
    if (members.length > 1) {
      await requireFeature(c.get('organizationId')!, 'jobs.bulk_recovery')
    }
    return c.json(await retryFailedJobs(queue, members))
  })

export default app
