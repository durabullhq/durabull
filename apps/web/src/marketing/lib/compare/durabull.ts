import { MCP_FACTS, MCP_URL } from '@/marketing/lib/mcp-facts'
import { CLOUD_PRICING_SUMMARY } from '@/marketing/lib/pricing'

export const DURABULL = {
  name: 'Durabull',
  website: 'https://durabull.io',
  app: 'https://app.durabull.io',
  mcpUrl: MCP_URL,
  pricing: `${CLOUD_PRICING_SUMMARY} Redis, worker compute, and infrastructure operations remain your costs.`,
  license: 'Apache License 2.0 (OSI-approved open source). Self-host on your own infrastructure.',
  discovery:
    'SCAN for `<prefix>:*:meta` (default prefix `bull`). No worker SDK required to list queues or inspect jobs.',
  multiEnv:
    'Multiple Redis connections per organization, tagged development / staging / production.',
  alerts:
    'Failure threshold, failure rate, queue stalled, per-job failed, missing workers, growing backlog, missed scheduled runs, Redis health. Delivery: a native Slack app (acknowledge, resolve, snooze and retry from the message; /durabull commands; link previews), email, PagerDuty (opens an incident and closes it when the alert resolves), HMAC-signed webhooks, Linear.',
  mcp: `${MCP_FACTS.tools} MCP tools (${MCP_FACTS.readTools} read, ${MCP_FACTS.writeTools} write), ${MCP_FACTS.scopes} OAuth scopes, ${MCP_FACTS.prompts} operator prompts. Hosted at ${MCP_URL}. Write scopes are opt-in: retry, promote, pause/resume, alert ack/resolve/snooze. Destructive Redis commands and payload edits are not exposed over MCP.`,
  caveats: [
    'Connects to Redis-backed BullMQ; BullMQ’s PostgreSQL backend is not currently supported.',
    'Redis must be reachable from the Durabull deployment, with credentials and permissions for the requested operations.',
    'MCP redaction filters sensitive fields and common secret patterns; it is not a guarantee that arbitrary payloads contain no sensitive data.',
    'Throughput charts need BullMQ metrics enabled on workers (`metrics.maxDataPoints`).',
    'Job logs appear only when workers call `job.log()`.',
  ],
} as const
