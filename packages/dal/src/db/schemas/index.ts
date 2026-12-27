// Relations (consolidated to avoid circular dependencies)

// Activity log schema exports
export {
  type ActivityDetail,
  type ActivityOutcome,
  type ActivitySource,
  activityOutcomes,
  activitySources,
  organizationActivity,
} from './activity/schema'
export type { NewOrganizationActivity, OrganizationActivity } from './activity/types'
// Alert Check Cursor schema exports
export { alertCheckCursor } from './alert-check-cursor/schema'
export type { AlertCheckCursor, NewAlertCheckCursor } from './alert-check-cursor/types'
// Alert Delivery schema exports
export {
  type AlertDeliveryChannelType,
  type AlertDeliveryStatus,
  alertDelivery,
  alertDeliveryChannelTypes,
  alertDeliveryStatuses,
} from './alert-delivery/schema'
export type { AlertDelivery, NewAlertDelivery } from './alert-delivery/types'
// Alert Destination schema exports
export {
  type AlertDestinationConfig,
  type AlertDestinationType,
  type AlertEmailDestinationConfig,
  type AlertLinearDestinationConfig,
  type AlertPagerDutyDestinationConfig,
  type AlertSlackDestinationConfig,
  alertDestination,
  alertDestinationTypes,
  alertWebhookDestination,
  type SlackMentionMode,
  isPagerDutyRegion,
  type PagerDutyRegion,
  pagerDutyRegions,
  slackMentionModes,
} from './alert-destination/schema'
export type {
  AlertDestination,
  AlertWebhookDestination,
  NewAlertDestination,
  NewAlertWebhookDestination,
} from './alert-destination/types'
// Alert Event schema exports
export {
  type AlertEventStatus,
  type AlertResolutionReason,
  alertEvent,
  alertEventStatuses,
  alertResolutionReasons,
} from './alert-event/schema'
export type { AlertEvent, NewAlertEvent } from './alert-event/types'
// Alert Rule schema exports
export { type AlertRuleType, alertRule, alertRuleTypes } from './alert-rule/schema'
export type { AlertRule, NewAlertRule } from './alert-rule/types'
// Auth schema exports
export { authAccount, authSession, authVerification } from './auth/schema'
export type {
  AuthAccount,
  AuthSession,
  AuthVerification,
  NewAuthAccount,
  NewAuthSession,
  NewAuthVerification,
} from './auth/types'
// Background lease schema exports
export { backgroundLease } from './background-lease/schema'
export type { BackgroundLease, NewBackgroundLease } from './background-lease/types'
// Billing schema exports
export {
  type BillingCheckoutAttemptStatus,
  type BillingLimitsJson,
  type BillingResourceKind,
  type BillingWebhookEventStatus,
  billingCheckoutAttempt,
  billingCheckoutAttemptStatuses,
  billingEntitlementOverride,
  billingOperatorAction,
  billingResourceKinds,
  billingResourceSuspension,
  billingSubscription,
  billingWebhookEvent,
  billingWebhookEventStatuses,
  organizationBillingAccount,
  organizationEntitlement,
} from './billing/schema'
export type {
  BillingCheckoutAttempt,
  BillingEntitlementOverride,
  BillingOperatorAction,
  BillingResourceSuspension,
  BillingSubscription,
  BillingWebhookEvent,
  NewBillingCheckoutAttempt,
  NewBillingEntitlementOverride,
  NewBillingResourceSuspension,
  NewBillingSubscription,
  NewBillingWebhookEvent,
  NewOrganizationBillingAccount,
  NewOrganizationEntitlement,
  OrganizationBillingAccount,
  OrganizationEntitlement,
} from './billing/types'
// Linear integration schema exports
export {
  type LinearIntegrationValidationStatus,
  linearIntegration,
  linearIntegrationValidationStatuses,
} from './linear-integration/schema'
export type {
  LinearIntegration,
  NewLinearIntegration,
} from './linear-integration/types'
export { linearIssueResolution } from './linear-issue-resolution/schema'
export { linearJobIssue } from './linear-job-issue/schema'
export type { LinearJobIssue, NewLinearJobIssue } from './linear-job-issue/types'
export { linearJobIssueEvent } from './linear-job-issue-event/schema'
export type {
  LinearJobIssueEvent,
  NewLinearJobIssueEvent,
} from './linear-job-issue-event/types'
export { linearOauthState } from './linear-oauth-state/schema'
export type { LinearOauthState, NewLinearOauthState } from './linear-oauth-state/types'
export {
  type McpPrincipalType,
  mcpAuditEvent,
  mcpPolicyBinding,
  mcpPrincipalTypes,
  mcpServiceAccount,
  mcpServiceAccountSecret,
} from './mcp-policy/schema'
export type {
  McpAuditEvent,
  McpPolicyBinding,
  McpServiceAccount,
  McpServiceAccountSecret,
  NewMcpAuditEvent,
  NewMcpPolicyBinding,
  NewMcpServiceAccount,
  NewMcpServiceAccountSecret,
} from './mcp-policy/types'
export { oauthAccessToken, oauthApplication, oauthConsent } from './oauth-mcp/schema'
export type {
  NewOauthAccessToken,
  NewOauthApplication,
  NewOauthConsent,
  OauthAccessToken,
  OauthApplication,
  OauthConsent,
} from './oauth-mcp/types'
// Organization schema exports
export { invitation, member, organization } from './organization/schema'
export type {
  Invitation,
  Member,
  NewInvitation,
  NewMember,
  NewOrganization,
  Organization,
} from './organization/types'
export { queueHistory } from './queue-history/schema'
export type { NewQueueHistoryRow, QueueHistoryRow } from './queue-history/types'
// Redis Connection schema exports
export {
  type ConnectionEnvironment,
  connectionEnvironments,
  redisConnection,
} from './redis-connection/schema'
export type { NewRedisConnection, RedisConnection } from './redis-connection/types'
export {
  type QueueDiscoveryState,
  queueDiscoveryStates,
  redisDiscoveredQueue,
} from './redis-discovered-queue/schema'
export type {
  NewRedisDiscoveredQueue,
  RedisDiscoveredQueue,
} from './redis-discovered-queue/types'
export { redisHealthSample } from './redis-health-sample/schema'
export type { NewRedisHealthSample, RedisHealthSample } from './redis-health-sample/types'
// Relations v2 - single consolidated relations object
export { relations } from './relations'
// Slack integration schema exports
export {
  type SlackAlertMessageState,
  slackAlertMessage,
  slackAlertMessageStates,
} from './slack-alert-message/schema'
export type { NewSlackAlertMessage, SlackAlertMessage } from './slack-alert-message/types'
export {
  type SlackInstallationStatus,
  slackInstallation,
  slackInstallationStatuses,
} from './slack-installation/schema'
export type { NewSlackInstallation, SlackInstallation } from './slack-installation/types'
export { slackOauthState } from './slack-oauth-state/schema'
export type { NewSlackOauthState, SlackOauthState } from './slack-oauth-state/types'
// Telemetry installation schema exports
export { telemetryInstallation } from './telemetry-installation/schema'
export type {
  NewTelemetryInstallation,
  TelemetryInstallation,
} from './telemetry-installation/types'
// User schema exports
export { user } from './user/schema'
export type { NewUser, User } from './user/types'
// User settings schema exports
export { type Theme, ThemeValues } from './user-settings/enums'
export { userSettings } from './user-settings/schema'
export type { NewUserSettings, UserSettings } from './user-settings/types'
export { weeklyEmailDelivery, weeklyEmailOptOut } from './weekly-email/schema'
