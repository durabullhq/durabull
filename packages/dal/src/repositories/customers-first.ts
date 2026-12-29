import { DEMO_ID_PATTERN } from '@durabull/utils/demo-account'
import { type SQL, type SQLWrapper, sql } from 'drizzle-orm'

/**
 * Goes before every other order of work that waits in one line for all organizations: a visitor of
 * the demo (docs/adr/0004) can create hundreds of incidents, and no customer may wait behind them.
 */
export function customersFirst(organizationId: SQLWrapper): SQL {
  return sql`(${organizationId} LIKE ${DEMO_ID_PATTERN})`
}
