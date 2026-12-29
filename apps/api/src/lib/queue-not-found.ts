import { HTTPException } from 'hono/http-exception'

/**
 * There is no such queue in Redis. The API answers with a 404, and `code` is the one that MCP
 * tools report.
 */
export class QueueNotFoundError extends HTTPException {
  readonly code = 'not_found'

  constructor(
    queueName: string,
    message = `Queue "${queueName}" does not exist on this connection.`
  ) {
    super(404, {
      message,
      res: Response.json({ error: message, code: 'queue_not_found', message }, { status: 404 }),
    })
    this.name = 'QueueNotFoundError'
  }
}
