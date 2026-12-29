/**
 * Analytics Event Names and Property Types
 *
 * Naming Convention: object_action
 * - Objects: user, organization, connection, queue, job, invitation, theme, scheduled_job, redis_key
 * - Actions: created, updated, deleted, viewed, clicked, selected, paused, resumed, etc.
 *
 * Event names are lowercase with underscores for consistency with PostHog conventions
 */

/**
 * All analytics event names
 * Use these constants throughout the app to ensure consistency
 */
export const AnalyticsEvents = {
  // Auth Events
  /** Server: an account now exists. Count signups with this one. */
  USER_CREATED: 'user_created',
  /** Browser: the form was sent. With Google and GitHub that is the click, before an account exists. */
  USER_SIGNED_UP: 'user_signed_up',
  USER_SIGNED_IN: 'user_signed_in',
  USER_SIGNED_OUT: 'user_signed_out',
  USER_ACCOUNT_LINKED: 'user_account_linked',
  USER_ACCOUNT_UNLINKED: 'user_account_unlinked',

  // Organization Events
  ORGANIZATION_CREATED: 'organization_created',
  ORGANIZATION_SWITCHED: 'organization_switched',
  ORGANIZATION_SLUG_CHECKED: 'organization_slug_checked',

  // Team/Member Events
  MEMBER_INVITED: 'member_invited',
  MEMBER_REMOVED: 'member_removed',
  MEMBER_ROLE_UPDATED: 'member_role_updated',

  // Invitation Events
  INVITATION_ACCEPTED: 'invitation_accepted',
  INVITATION_REJECTED: 'invitation_rejected',
  INVITATION_CANCELLED: 'invitation_cancelled',
  INVITATION_RESENT: 'invitation_resent',

  // Connection Events
  CONNECTION_CREATED: 'connection_created',
  CONNECTION_UPDATED: 'connection_updated',
  CONNECTION_DELETED: 'connection_deleted',
  CONNECTION_TESTED: 'connection_tested',
  CONNECTION_SET_DEFAULT: 'connection_set_default',
  CONNECTION_SELECTED: 'connection_selected',
  CONNECTION_URL_TOGGLED: 'connection_url_toggled',

  // Queue Events
  QUEUE_PAUSED: 'queue_paused',
  QUEUE_RESUMED: 'queue_resumed',
  QUEUE_CLEANED: 'queue_cleaned',
  QUEUE_PURGED: 'queue_purged',
  QUEUE_OBLITERATED: 'queue_obliterated',
  QUEUE_DELETED: 'queue_deleted',
  QUEUE_FLOW_CONTROLS_UPDATED: 'queue_flow_controls_updated',
  QUEUE_RATE_LIMIT_CLEARED: 'queue_rate_limit_cleared',
  QUEUE_VIEWED: 'queue_viewed',
  QUEUE_LIST_VIEWED: 'queue_list_viewed',
  QUEUE_EMPTY_TOGGLE: 'queue_empty_toggle',
  QUEUE_LIST_SORTED: 'queue_list_sorted',
  QUEUE_LIST_FILTERED: 'queue_list_filtered',
  QUEUE_LIST_DEFAULT_VIEW_SAVED: 'queue_list_default_view_saved',

  // Job Events
  JOB_VIEWED: 'job_viewed',
  JOBS_RETRIED: 'jobs_retried',
  JOBS_INVOKED: 'jobs_invoked',
  JOBS_REMOVED: 'jobs_removed',
  JOB_ADDED: 'job_added',
  JOB_DATA_COPIED: 'job_data_copied',
  JOB_DATA_UPDATED: 'job_data_updated',
  JOB_ERROR_COPIED: 'job_error_copied',
  JOB_LOG_COPIED: 'job_log_copied',
  JOB_TAB_CHANGED: 'job_tab_changed',
  JOB_STATUS_FILTERED: 'job_status_filtered',

  // Scheduled Job Events
  SCHEDULED_JOB_CREATED: 'scheduled_job_created',
  SCHEDULED_JOB_UPDATED: 'scheduled_job_updated',
  SCHEDULED_JOB_REMOVED: 'scheduled_job_removed',
  SCHEDULED_JOBS_VIEWED: 'scheduled_jobs_viewed',
  SCHEDULED_JOBS_EXPANDED: 'scheduled_jobs_expanded',
  SCHEDULED_JOBS_COLLAPSED: 'scheduled_jobs_collapsed',

  // Redis Key Events
  REDIS_KEYS_VIEWED: 'redis_keys_viewed',
  REDIS_KEY_DELETED: 'redis_key_deleted',
  REDIS_KEY_COPIED: 'redis_key_copied',
  REDIS_KEY_SELECTED: 'redis_key_selected',
  REDIS_KEY_FILTER_CHANGED: 'redis_key_filter_changed',

  // Worker Events
  WORKERS_VIEWED: 'workers_viewed',

  // UI Events
  THEME_CHANGED: 'theme_changed',
  DIALOG_OPENED: 'dialog_opened',
  DIALOG_CLOSED: 'dialog_closed',
  FAILED_ATTEMPT_EXPANDED: 'failed_attempt_expanded',
  FAILED_ATTEMPT_COLLAPSED: 'failed_attempt_collapsed',
  JSON_NODE_EXPANDED: 'json_node_expanded',
  JSON_COPIED: 'json_copied',

  // Suggested alerts, offered on a connection without alert rules
  SUGGESTED_ALERTS_SHOWN: 'suggested_alerts_shown',
  SUGGESTED_ALERTS_DISMISSED: 'suggested_alerts_dismissed',
  SUGGESTED_ALERTS_ENABLED: 'suggested_alerts_enabled',

  // Page View Events
  TEAM_VIEWED: 'team_viewed',
  CONNECTIONS_VIEWED: 'connections_viewed',

  // Job Log Events
  JOB_LOGS_CLEARED: 'job_logs_cleared',

  // Settings Events
  SETTINGS_VIEWED: 'settings_viewed',

  // Demo (docs/demo-analytics.md). The one in the browser is only seen being opened; it sends nothing.
  DEMO_OPENED: 'demo_opened',
  // Live demo accounts (server)
  DEMO_VISIT_STARTED: 'demo_visit_started',
  DEMO_VISIT_REFUSED: 'demo_visit_refused',
  DEMO_VISIT_ENDED: 'demo_visit_ended',
  // Live demo accounts (browser)
  /** Any product event of a visitor, so that the product's own events are about customers only. */
  DEMO_ACTION: 'demo_action',
  DEMO_SIGNUP_CLICKED: 'demo_signup_clicked',

  // App Lifecycle Events
  APP_UPDATE_CLICKED: 'app_update_clicked',

  // GitHub star prompt (open-source growth)
  GITHUB_STAR_PROMPT_SHOWN: 'github_star_prompt_shown',
  GITHUB_STAR_PROMPT_DISMISSED: 'github_star_prompt_dismissed',
  GITHUB_STAR_CLICKED: 'github_star_clicked',
  /** Server heartbeat, once per UTC day per running process (restarts may repeat it). Counts active installs. */
  INSTANCE_ACTIVE: 'instance_active',

  // Billing Events (Durabull Cloud subscriptions)
  PRICING_VIEWED: 'pricing_viewed',
  UPGRADE_PROMPT_SHOWN: 'upgrade_prompt_shown',
  CHECKOUT_STARTED: 'checkout_started',
  CHECKOUT_COMPLETED: 'checkout_completed',
  /** The same as an event of the person who paid. The others belong to the organization alone. */
  USER_CHECKOUT_COMPLETED: 'user_checkout_completed',
  TRIAL_STARTED: 'trial_started',
  TRIAL_ENDED: 'trial_ended',
  SUBSCRIPTION_ACTIVATED: 'subscription_activated',
  PLAN_CHANGED: 'plan_changed',
  PAYMENT_FAILED: 'payment_failed',
  SUBSCRIPTION_CANCELED: 'subscription_canceled',
  FEATURE_DENIED: 'feature_denied',

  // Slack app. Server events record outcomes (authoritative); browser events
  // record intent in the settings UI (`*_clicked`, `*_viewed`).
  // Lifecycle (server)
  SLACK_CONNECT_STARTED: 'slack_connect_started',
  SLACK_CONNECTED: 'slack_connected',
  SLACK_CONNECT_FAILED: 'slack_connect_failed',
  SLACK_DISCONNECTED: 'slack_disconnected',
  SLACK_UNINSTALLED_FROM_SLACK: 'slack_uninstalled_from_slack',
  SLACK_SETTINGS_UPDATED: 'slack_settings_updated',
  SLACK_CONNECTION_TESTED: 'slack_connection_tested',
  // Destinations (server)
  SLACK_DESTINATION_CREATED: 'slack_destination_created',
  SLACK_DESTINATION_UPDATED: 'slack_destination_updated',
  SLACK_DESTINATION_DELETED: 'slack_destination_deleted',
  SLACK_DESTINATION_TESTED: 'slack_destination_tested',
  // Alert delivery (server)
  SLACK_ALERT_POSTED: 'slack_alert_posted',
  SLACK_ALERT_POST_FAILED: 'slack_alert_post_failed',
  SLACK_ALERT_MESSAGE_SYNCED: 'slack_alert_message_synced',
  // In-Slack usage (server)
  SLACK_COMMAND_RUN: 'slack_command_run',
  SLACK_ACTION_PERFORMED: 'slack_action_performed',
  SLACK_LINK_CLICKED: 'slack_link_clicked',
  SLACK_APP_HOME_OPENED: 'slack_app_home_opened',
  SLACK_LINKS_UNFURLED: 'slack_links_unfurled',
  // Settings UI (browser)
  SLACK_INSTALL_LINK_OPENED: 'slack_install_link_opened',
  SLACK_CONNECT_CLICKED: 'slack_connect_clicked',
  SLACK_MANIFEST_VIEWED: 'slack_manifest_viewed',
  SLACK_MANIFEST_COPIED: 'slack_manifest_copied',
  SLACK_DOCS_CLICKED: 'slack_docs_clicked',
  SLACK_CHANNELS_REFRESHED: 'slack_channels_refreshed',

  // Canonical MCP wire values; server captures use @posthog/mcp constants.
  // Shared literals keep the server SDK out of browser bundles (contract tested).
  MCP_RPC_REQUESTED: 'mcp_rpc_requested',
  MCP_RPC_COMPLETED: 'mcp_rpc_completed',
  MCP_REQUEST_COMPLETED: 'mcp_request_completed',
  MCP_AUTH_SUCCEEDED: 'mcp_auth_succeeded',
  MCP_CONNECTION_INITIALIZED: '$mcp_initialize',
  MCP_OAUTH_REQUESTED: 'mcp_oauth_requested',
  MCP_OAUTH_COMPLETED: 'mcp_oauth_completed',
  MCP_OPERATIONAL_SIGNAL: 'mcp_operational_signal',
  MCP_TOOL_CALLED: '$mcp_tool_call',
  MCP_TOOLS_LISTED: '$mcp_tools_list',
  MCP_RESOURCES_LISTED: '$mcp_resources_list',
  MCP_RESOURCE_READ: '$mcp_resource_read',
  MCP_PROMPTS_LISTED: '$mcp_prompts_list',
  MCP_PROMPT_GET: '$mcp_prompt_get',
  MCP_TOOL_DENIED: 'mcp_tool_denied',
  MCP_AUTH_FAILED: 'mcp_auth_failed',
  MCP_RATE_LIMITED: 'mcp_rate_limited',
  MCP_CLIENT_REGISTERED: 'mcp_client_registered',
  MCP_CONSENT_GRANTED: 'mcp_consent_granted',
  MCP_CONSENT_DENIED: 'mcp_consent_denied',
} as const

/**
 * Type for all event names
 */
export type AnalyticsEventName = (typeof AnalyticsEvents)[keyof typeof AnalyticsEvents]

/**
 * Common property keys used across events
 */
export const AnalyticsProperties = {
  // User properties
  USER_ID: 'user_id',
  EMAIL: 'email',

  // Auth properties
  AUTH_METHOD: 'auth_method',
  PROVIDER: 'provider',

  // Organization properties
  ORGANIZATION_ID: 'organization_id',
  ORGANIZATION_NAME: 'organization_name',
  ORGANIZATION_SLUG: 'organization_slug',

  // Connection properties
  CONNECTION_ID: 'connection_id',
  CONNECTION_NAME: 'connection_name',
  CONNECTION_ENVIRONMENT: 'connection_environment',
  IS_DEFAULT: 'is_default',

  // Queue properties
  QUEUE_NAME: 'queue_name',
  QUEUE_STATUS: 'queue_status',
  JOB_COUNT: 'job_count',

  // Job properties
  JOB_ID: 'job_id',
  JOB_IDS: 'job_ids',
  JOB_STATUS: 'job_status',
  JOB_TAB: 'job_tab',

  // Invitation properties
  INVITATION_ID: 'invitation_id',
  INVITEE_EMAIL: 'invitee_email',
  MEMBER_ROLE: 'member_role',

  // Member properties
  MEMBER_ID: 'member_id',
  OLD_ROLE: 'old_role',
  NEW_ROLE: 'new_role',

  // UI properties
  THEME: 'theme',
  DIALOG_TYPE: 'dialog_type',
  ACTION: 'action',

  // Result properties
  SUCCESS: 'success',
  ERROR_MESSAGE: 'error_message',

  // Filter properties
  FILTER_STATUS: 'filter_status',
  EXCLUDE_BULL_KEYS: 'exclude_bull_keys',
  SEARCH_PATTERN: 'search_pattern',

  // Redis key properties
  REDIS_KEY: 'redis_key',

  // Scheduled job properties
  SCHEDULER_ID: 'scheduler_id',

  // Metadata
  API_BUILD_ID: 'api_build_id',
  API_VERSION: 'api_version',
  APP_BUILD_ID: 'app_build_id',
  APP_VERSION: 'app_version',
  CLIENT_BUILD_ID: 'client_build_id',
  CLIENT_VERSION: 'client_version',
  PAGE: 'page',
  RELEASE_CHANNEL: 'release_channel',
  DEPLOYMENT: 'deployment',
  DISTRIBUTION: 'distribution',
  SURFACE: 'surface',
  SERVER_BUILD_ID: 'server_build_id',
  SERVER_VERSION: 'server_version',
  TAB: 'tab',
  UPDATE_REASON: 'update_reason',
  VISIBLE: 'visible',

  // MCP properties (sanitized — no raw IDs or connection names)
  MCP_METHOD: 'mcp_method',
  TOOL_NAME: 'tool_name',
  PRINCIPAL_TYPE: 'principal_type',
  RESPONSE_CLASS: 'response_class',
  DENIAL_REASON_CATEGORY: 'denial_reason_category',
  MCP_AUTH_FAILURE: 'mcp_auth_failure',
  MCP_RATE_LIMIT_SCOPE: 'mcp_rate_limit_scope',
  REDACTION_COUNT: 'redaction_count',

  // Slack properties (coarse labels and counts only: never channel, team, user or message ids)
  SLACK_SURFACE: 'slack_surface',
  SLACK_COMMAND: 'slack_command',
  SLACK_ACTION: 'slack_action',
  SLACK_OUTCOME: 'slack_outcome',
  SLACK_SOURCE: 'slack_source',
  SLACK_RETURN_TO: 'slack_return_to',
  SLACK_REINSTALL: 'slack_reinstall',
  SLACK_SETTING: 'slack_setting',
  SLACK_ENABLED: 'slack_enabled',
  SLACK_REVOKED_TOKEN: 'slack_revoked_token',
  SLACK_SHARED_WORKSPACE: 'slack_shared_workspace',
  SLACK_REASON: 'slack_reason',
  SLACK_ERROR_CODE: 'slack_error_code',
  SLACK_LINK_KIND: 'slack_link_kind',
  SLACK_LINK_COUNT: 'slack_link_count',
  SLACK_ORGANIZATION_COUNT: 'slack_organization_count',
  SLACK_MENTION: 'slack_mention',
  SLACK_USER_GROUP_COUNT: 'slack_user_group_count',
  /** The destination's thread-updates setting is on. */
  SLACK_THREAD_UPDATES: 'slack_thread_updates',
  /** A thread reply describing the state change was posted. */
  SLACK_THREAD_REPLY_POSTED: 'slack_thread_reply_posted',
  SLACK_SNOOZE_MINUTES: 'slack_snooze_minutes',
  SLACK_ALERT_STATE: 'slack_alert_state',
  SLACK_STATE_CHANGED: 'slack_state_changed',
  SLACK_RULE_TYPE: 'slack_rule_type',
  SLACK_ACTIONS_ENABLED: 'slack_actions_enabled',
  SLACK_UNFURLS_ENABLED: 'slack_unfurls_enabled',
  SLACK_MISSING_SCOPE_COUNT: 'slack_missing_scope_count',
  SLACK_IDENTIFIED_MEMBER: 'slack_identified_member',

  // Demo properties (coarse labels and counts only: nothing a visitor typed)
  /** `live` for an account on the server, `browser` for made-up data in the page. */
  DEMO_KIND: 'demo_kind',
  /** Where the button was that somebody clicked. */
  DEMO_PLACEMENT: 'demo_placement',
  /** What led to this visit: `site`, `demo_page` or `restart`. */
  DEMO_ENTRY: 'demo_entry',
  /** Why a visit was refused or ended. */
  DEMO_REASON: 'demo_reason',
  /** The product event behind a `demo_action`. */
  DEMO_ACTION: 'demo_action',
  /** False if the browser has no PostHog cookie. Such a visit cannot be linked to a signup. */
  DEMO_LINKED: 'demo_linked',
  DEMO_ACCOUNTS_IN_USE: 'demo_accounts_in_use',
  /** From the start to the last sign of somebody being there. */
  DEMO_ENGAGED_MINUTES: 'demo_engaged_minutes',
  DEMO_CHANGES: 'demo_changes',
  /** Whether the visitor's own agent was `none`, `offered` a token or `used` it. */
  DEMO_AGENT: 'demo_agent',
} as const

/** Where in Slack (or Durabull) a Slack interaction happened. */
export const SlackSurface = {
  SLASH_COMMAND: 'slash_command',
  MENTION: 'mention',
  DIRECT_MESSAGE: 'direct_message',
  ALERT_MESSAGE: 'alert_message',
  /** A non-alert message Durabull posted, such as an @Durabull reply. */
  MESSAGE: 'message',
  EPHEMERAL: 'ephemeral',
  APP_HOME: 'app_home',
  LINK_UNFURL: 'link_unfurl',
  SETTINGS: 'settings',
  DESTINATIONS: 'destinations',
  INSTALL_LINK: 'install_link',
  OAUTH: 'oauth',
  /** The durabull.io marketing and docs site. */
  MARKETING_SITE: 'marketing_site',
} as const

export type SlackSurfaceValue = (typeof SlackSurface)[keyof typeof SlackSurface]

/**
 * Auth method values
 */
export const AuthMethod = {
  EMAIL: 'email',
  GOOGLE: 'google',
  GITHUB: 'github',
} as const

export type AuthMethodType = (typeof AuthMethod)[keyof typeof AuthMethod]

/**
 * Dialog type values
 */
export const DialogType = {
  CREATE_CONNECTION: 'create_connection',
  EDIT_CONNECTION: 'edit_connection',
  DELETE_CONNECTION: 'delete_connection',
  CREATE_ORGANIZATION: 'create_organization',
  DELETE_QUEUE: 'delete_queue',
  PURGE_QUEUE: 'purge_queue',
  QUEUE_FLOW_CONTROLS: 'queue_flow_controls',
  INVITE_MEMBER: 'invite_member',
  REMOVE_MEMBER: 'remove_member',
  CANCEL_INVITATION: 'cancel_invitation',
  UNLINK_ACCOUNT: 'unlink_account',
  DELETE_REDIS_KEY: 'delete_redis_key',
  INVOKE_JOB: 'invoke_job',
  RETRY_JOB: 'retry_job',
  EDIT_JOB_DATA: 'edit_job_data',
  DUPLICATE_JOB: 'duplicate_job',
  ADD_JOB: 'add_job',
  ADD_SCHEDULED_JOB: 'add_scheduled_job',
  DELETE_JOB_LOGS: 'delete_job_logs',
  REMOVE_SLACK: 'remove_slack',
} as const

export type DialogTypeValue = (typeof DialogType)[keyof typeof DialogType]

/**
 * Environment values for connections
 */
export const ConnectionEnvironment = {
  DEVELOPMENT: 'development',
  STAGING: 'staging',
  PRODUCTION: 'production',
} as const

/**
 * Member role values
 */
export const MemberRole = {
  VIEWER: 'viewer',
  MEMBER: 'member',
  ADMIN: 'admin',
  OWNER: 'owner',
} as const

/**
 * Theme values
 */
export const ThemeValue = {
  LIGHT: 'light',
  DARK: 'dark',
  SYSTEM: 'system',
} as const

/**
 * Job tab values
 */
export const JobTab = {
  ATTEMPTS: 'attempts',
  DATA: 'data',
  LOGS: 'logs',
  OPTIONS: 'options',
} as const

/**
 * Queue tab values
 */
export const QueueTab = {
  JOBS: 'jobs',
  SCHEDULED: 'scheduled',
} as const

// ============================================================================
// Event Property Types - Define expected properties for each event
// ============================================================================

/**
 * Auth event properties
 */
export interface SignUpEventProperties {
  [AnalyticsProperties.AUTH_METHOD]: AuthMethodType
  [AnalyticsProperties.EMAIL]?: string
}

export interface SignInEventProperties {
  [AnalyticsProperties.AUTH_METHOD]: AuthMethodType
  [AnalyticsProperties.EMAIL]?: string
  [AnalyticsProperties.SUCCESS]: boolean
}

export interface AccountLinkEventProperties {
  [AnalyticsProperties.PROVIDER]: string
  [AnalyticsProperties.SUCCESS]: boolean
}

/**
 * Organization event properties
 */
export interface OrganizationSwitchedProperties {
  [AnalyticsProperties.ORGANIZATION_ID]: string
  [AnalyticsProperties.ORGANIZATION_NAME]: string
  [AnalyticsProperties.ORGANIZATION_SLUG]: string
}

/**
 * Connection event properties
 */
export interface ConnectionEventProperties {
  [AnalyticsProperties.CONNECTION_ID]?: string
  [AnalyticsProperties.CONNECTION_NAME]?: string
  [AnalyticsProperties.CONNECTION_ENVIRONMENT]?: string
  [AnalyticsProperties.IS_DEFAULT]?: boolean
  [AnalyticsProperties.SUCCESS]?: boolean
}

export interface ConnectionTestedProperties {
  [AnalyticsProperties.SUCCESS]: boolean
  [AnalyticsProperties.ERROR_MESSAGE]?: string
}

export interface ConnectionSelectedProperties {
  [AnalyticsProperties.CONNECTION_ID]: string
  [AnalyticsProperties.CONNECTION_NAME]: string
  [AnalyticsProperties.CONNECTION_ENVIRONMENT]: string
}

/**
 * Queue event properties
 */
export interface QueueEventProperties {
  [AnalyticsProperties.QUEUE_NAME]: string
  [AnalyticsProperties.SUCCESS]?: boolean
  [AnalyticsProperties.ERROR_MESSAGE]?: string
}

/**
 * `action` summarizes the change without values, e.g. `concurrency_set,rate_limit_removed`.
 */
export interface QueueFlowControlsUpdatedProperties extends QueueEventProperties {
  [AnalyticsProperties.ACTION]: string
}

export interface QueueCleanedProperties extends QueueEventProperties {
  [AnalyticsProperties.QUEUE_STATUS]: string
  [AnalyticsProperties.JOB_COUNT]: number
}

/**
 * Job event properties
 */
export interface JobViewedProperties {
  [AnalyticsProperties.QUEUE_NAME]: string
  [AnalyticsProperties.JOB_ID]: string
  [AnalyticsProperties.JOB_STATUS]?: string
}

export interface JobsOperationProperties {
  [AnalyticsProperties.QUEUE_NAME]: string
  [AnalyticsProperties.JOB_IDS]: string[]
  [AnalyticsProperties.JOB_COUNT]: number
  [AnalyticsProperties.SUCCESS]?: boolean
}

export interface JobTabChangedProperties {
  [AnalyticsProperties.JOB_ID]: string
  [AnalyticsProperties.JOB_TAB]: string
}

export interface JobStatusFilteredProperties {
  [AnalyticsProperties.QUEUE_NAME]: string
  [AnalyticsProperties.FILTER_STATUS]: string
}

/**
 * Invitation event properties
 */
export interface InvitationEventProperties {
  [AnalyticsProperties.INVITATION_ID]: string
  [AnalyticsProperties.SUCCESS]?: boolean
}

export interface MemberInvitedProperties {
  [AnalyticsProperties.INVITEE_EMAIL]: string
  [AnalyticsProperties.MEMBER_ROLE]: string
  [AnalyticsProperties.ORGANIZATION_ID]: string
  [AnalyticsProperties.SUCCESS]?: boolean
}

export interface MemberRemovedProperties {
  [AnalyticsProperties.MEMBER_ID]: string
  [AnalyticsProperties.ORGANIZATION_ID]: string
  [AnalyticsProperties.SUCCESS]?: boolean
}

export interface MemberRoleUpdatedProperties {
  [AnalyticsProperties.MEMBER_ID]: string
  [AnalyticsProperties.OLD_ROLE]: string
  [AnalyticsProperties.NEW_ROLE]: string
  [AnalyticsProperties.SUCCESS]?: boolean
}

/**
 * UI event properties
 */
export interface ThemeChangedProperties {
  [AnalyticsProperties.THEME]: string
}

export interface DialogEventProperties {
  [AnalyticsProperties.DIALOG_TYPE]: DialogTypeValue
}

/**
 * Redis key event properties
 */
export interface RedisKeyEventProperties {
  [AnalyticsProperties.REDIS_KEY]: string
  [AnalyticsProperties.SUCCESS]?: boolean
}

export interface RedisKeyFilterChangedProperties {
  [AnalyticsProperties.EXCLUDE_BULL_KEYS]: boolean
  [AnalyticsProperties.SEARCH_PATTERN]?: string
}

/**
 * Scheduled job event properties
 */
export interface ScheduledJobEventProperties {
  [AnalyticsProperties.QUEUE_NAME]: string
  [AnalyticsProperties.SCHEDULER_ID]: string
  [AnalyticsProperties.SUCCESS]?: boolean
}

/**
 * Job logs cleared event properties
 */
export interface JobLogsClearedProperties {
  [AnalyticsProperties.QUEUE_NAME]: string
  [AnalyticsProperties.JOB_ID]: string
  [AnalyticsProperties.SUCCESS]?: boolean
  [AnalyticsProperties.ERROR_MESSAGE]?: string
}
