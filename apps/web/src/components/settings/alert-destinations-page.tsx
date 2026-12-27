import {
  comparePlans,
  featureForDeliveryType,
  PLANS,
  type PlanCode,
} from '@durabull/api-client/billing'
import { BellRing, Link2, Mail, Plus, Send, Webhook } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  CapacityCount,
  LimitReachedNote,
  PausedBadge,
  PlanBadge,
  UpgradeNextStep,
} from '@/components/billing/plan-access'
import { SlackLogo } from '@/components/brand/slack-logo'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { useConnection } from '@/components/connection-provider'
import { SecretInput } from '@/components/secret-input'
import { PagerDutyDestinationFields } from '@/components/settings/pagerduty-destination-fields'
import { AdminActions } from '@/components/settings/settings-layout'
import { SlackDestinationFields } from '@/components/settings/slack-destination-fields'
import {
  SlackConnectButton,
  useSlackOauthResultToast,
} from '@/components/settings/slack-integration-card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Panel, SectionHeader } from '@/components/ui/section'
import { Select } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type {
  AlertDestinationCreateInput,
  AlertDestinationRecord,
  AlertDestinationType,
  AlertDestinationUpdateInput,
  LinearDestinationConfig,
  PagerDutyRegion,
  SlackDestinationConfig,
} from '@/hooks/use-alerts'
import {
  useAlertDestinations,
  useCreateAlertDestination,
  useDeleteAlertDestination,
  useLinearIntegration,
  useLinearMetadata,
  useTestAlertDestination,
  useUpdateAlertDestination,
} from '@/hooks/use-alerts'
import { useEntitlement } from '@/hooks/use-entitlement'
import { useSlackIntegration } from '@/hooks/use-slack'
import { isPlanDenial } from '@/lib/api'
import { DEFAULT_SLACK_DESTINATION_CONFIG, slackDestinationName } from '@/lib/slack-destination'

const TYPE_META: Record<
  AlertDestinationType,
  { label: string; icon: React.ComponentType<{ className?: string }>; description: string }
> = {
  slack: {
    label: 'Slack',
    icon: SlackLogo,
    description: 'Post incidents to a channel with acknowledge, resolve, snooze and retry buttons.',
  },
  pagerduty: {
    label: 'PagerDuty',
    icon: BellRing,
    description: 'Page whoever is on call. Incidents close by themselves when the alert resolves.',
  },
  webhook: {
    label: 'Webhook',
    icon: Webhook,
    description: 'Signed HTTPS deliveries to your own endpoint.',
  },
  email: {
    label: 'Email',
    icon: Mail,
    description: 'Send incident notifications to a shared inbox.',
  },
  linear: {
    label: 'Linear',
    icon: Link2,
    description: 'Create Linear issues through the org integration.',
  },
}

function getErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

function destinationTargetSummary(destination: AlertDestinationRecord): string {
  if (destination.type === 'webhook') return destination.url ?? '—'
  if (destination.type === 'email') {
    const target = destination.config.target
    return typeof target === 'string' ? target : '—'
  }
  if (destination.type === 'slack') {
    const config = destination.config as Partial<SlackDestinationConfig>
    const mention =
      config.mention === 'here' ? ' · @here' : config.mention === 'channel' ? ' · @channel' : ''
    const groups = config.userGroupIds?.length
      ? ` · ${config.userGroupIds.length} group${config.userGroupIds.length === 1 ? '' : 's'}`
      : ''
    return `#${config.channelName ?? config.channelId ?? '—'}${mention}${groups}`
  }
  if (destination.type === 'pagerduty') {
    return `${destination.config.region === 'eu' ? 'EU' : 'US'} region · key …${destination.secretLast4 ?? ''}`
  }
  return Object.keys(destination.config).length > 0 ? 'Linear (custom fields)' : 'Linear defaults'
}

export function AlertDestinationsPage() {
  const destinationsQuery = useAlertDestinations()
  const createDestination = useCreateAlertDestination()
  const updateDestination = useUpdateAlertDestination()
  const deleteDestination = useDeleteAlertDestination()
  const testDestination = useTestAlertDestination()
  const linearIntegrationQuery = useLinearIntegration()
  const slackQuery = useSlackIntegration()
  const { canOperate } = useConnection()
  useSlackOauthResultToast()

  const [createOpen, setCreateOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<AlertDestinationRecord | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<AlertDestinationRecord | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)

  const destinations = destinationsQuery.data?.destinations ?? []
  const canManage = destinationsQuery.data ? destinationsQuery.data.canManage !== false : undefined
  const linearConnected = linearIntegrationQuery.data?.integration?.validationStatus === 'valid'
  const slack: SlackAvailability = {
    configured: slackQuery.data?.configured === true,
    connected: slackQuery.data?.installation?.status === 'active',
    canManage: slackQuery.data?.canManage !== false,
    // A failed status request says nothing about the server's configuration.
    loadFailed: !slackQuery.data && slackQuery.isError,
    retry: () => void slackQuery.refetch(),
  }

  async function handleTest(destination: AlertDestinationRecord) {
    setTestingId(destination.id)
    try {
      const result = await testDestination.mutateAsync(destination.id)
      if (!result.success) {
        toast.error(`Test failed for ${destination.name}`, {
          description: result.error ?? `HTTP ${result.httpStatus ?? 'unknown'}`,
        })
        return
      }
      if (destination.type === 'webhook') {
        toast.success(`Test delivered to ${destination.name}`, {
          description: `HTTP ${result.httpStatus ?? 'unknown'} in ${result.durationMs ?? '?'}ms`,
        })
      } else if (destination.type === 'linear') {
        toast.success(`Linear connection verified for ${destination.name}`, {
          description: result.organizationName,
        })
      } else if (destination.type === 'slack') {
        toast.success('Test message posted to Slack', {
          description: result.channelName ? `#${result.channelName}` : destination.name,
        })
      } else if (destination.type === 'pagerduty') {
        toast.success('PagerDuty accepted the test', {
          description: `Check that ${destination.name} shows a new incident that is already resolved.`,
        })
      } else {
        toast.success(`Email delivery is configured for ${destination.name}`)
      }
    } catch (error) {
      if (isPlanDenial(error)) return
      toast.error(`Test failed for ${destination.name}`, {
        description: getErrorMessage(error, 'Please try again.'),
      })
    } finally {
      setTestingId(null)
    }
  }

  async function handleDeleteConfirmed(destination: AlertDestinationRecord) {
    try {
      await deleteDestination.mutateAsync(destination.id)
      toast.success('Destination deleted', {
        description: `${destination.name} was removed.`,
      })
      setDeleteTarget(null)
    } catch (error) {
      toast.error('Failed to delete destination', {
        description: getErrorMessage(error, 'Remove it from alert rules first.'),
      })
    }
  }

  return (
    <div className="max-w-4xl space-y-3">
      <SectionHeader
        title="Alert destinations"
        count={destinations.length > 0 ? destinations.length : undefined}
        description="Where incidents are sent. Edits apply to every connection and rule that uses them."
        actions={
          <AdminActions
            canManage={canManage}
            note="Only owners and admins can change destinations."
          >
            <div className="flex items-center gap-3">
              <CapacityCount limit="alerts.destinations" />
              <Button type="button" size="xs" onClick={() => setCreateOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                Add destination
              </Button>
            </div>
          </AdminActions>
        }
      />
      <Panel>
        {destinationsQuery.isError ? (
          <EmptyState
            size="inline"
            tone="danger"
            icon={Send}
            title="Failed to load alert destinations."
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void destinationsQuery.refetch()}
              >
                Retry
              </Button>
            }
          />
        ) : canManage === undefined ? (
          <div className="divide-y">
            {Array.from({ length: 3 }, (_, index) => (
              <div key={index} className="flex items-center gap-4 px-4 py-3">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-4 flex-1" />
                <Skeleton className="h-7 w-28" />
              </div>
            ))}
          </div>
        ) : destinations.length === 0 ? (
          <EmptyState
            size="inline"
            className="py-14"
            icon={Send}
            title="No destinations yet"
            description={
              canManage
                ? 'A destination is a Slack channel, PagerDuty, a webhook, an email address, or Linear. Create one, then pick it on any alert rule.'
                : 'A destination is a Slack channel, PagerDuty, a webhook, an email address, or Linear. Ask an organization owner or admin to add one, then pick it on any alert rule.'
            }
            actions={
              canManage ? (
                <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
                  <Plus className="h-4 w-4" />
                  Add destination
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="divide-y">
            {destinations.map((destination) => (
              <DestinationRow
                key={destination.id}
                destination={destination}
                canManage={canManage === true}
                isTesting={testingId === destination.id}
                onTest={canOperate ? () => void handleTest(destination) : undefined}
                onEdit={() => setEditTarget(destination)}
                onDelete={() => setDeleteTarget(destination)}
              />
            ))}
          </div>
        )}
      </Panel>

      <CreateDestinationDialog
        // Closes if the role is lost meanwhile; the refusal is shown as a toast.
        open={createOpen && canManage !== false}
        onOpenChange={setCreateOpen}
        linearConnected={linearConnected}
        slack={slack}
        isSaving={createDestination.isPending}
        onCreate={async (input) => {
          try {
            await createDestination.mutateAsync(input)
            toast.success('Destination created', { description: input.name })
            setCreateOpen(false)
          } catch (error) {
            if (isPlanDenial(error)) return
            toast.error('Failed to create destination', {
              description: getErrorMessage(error, 'Please check the fields and try again.'),
            })
          }
        }}
      />

      {editTarget && canManage !== false ? (
        <EditDestinationDialog
          key={editTarget.id}
          destination={editTarget}
          linearConnected={linearConnected}
          isSaving={updateDestination.isPending}
          onOpenChange={(open) => {
            if (!open) setEditTarget(null)
          }}
          onSave={async (input) => {
            try {
              await updateDestination.mutateAsync({ destinationId: editTarget.id, input })
              toast.success('Destination updated', { description: editTarget.name })
              setEditTarget(null)
            } catch (error) {
              if (isPlanDenial(error)) return
              toast.error('Failed to update destination', {
                description: getErrorMessage(error, 'Please check the fields and try again.'),
              })
            }
          }}
        />
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null && canManage !== false}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
        title="Delete destination"
        description={`Delete "${deleteTarget?.name ?? ''}"? Rules can no longer route to it, and this cannot be undone.`}
        confirmLabel="Delete"
        destructive
        isConfirming={deleteDestination.isPending}
        onConfirm={() => deleteTarget && void handleDeleteConfirmed(deleteTarget)}
      />
    </div>
  )
}

function DestinationRow({
  destination,
  canManage,
  isTesting,
  onTest,
  onEdit,
  onDelete,
}: {
  destination: AlertDestinationRecord
  canManage: boolean
  isTesting: boolean
  /** Absent when the user may not send test messages. */
  onTest?: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const meta = TYPE_META[destination.type]
  const Icon = meta.icon
  const inUse = destination.inUseByRuleCount > 0
  const entitlement = useEntitlement()
  const paused = entitlement.isPaused('alert_destination', destination.id)
  // After a downgrade the destination is kept, but nothing is delivered to it.
  const paidFeature = featureForDeliveryType(destination.type)
  const requiredPlan = paidFeature ? entitlement.feature(paidFeature).requiredPlan : null
  const slackTeamId = useSlackIntegration().data?.installation?.slackTeamId
  const savedTeamId =
    destination.type === 'slack'
      ? (destination.config as { slackTeamId?: unknown } | undefined)?.slackTeamId
      : undefined
  // The channel was picked in a workspace other than the one now connected.
  const otherWorkspace =
    typeof savedTeamId === 'string' && Boolean(slackTeamId) && savedTeamId !== slackTeamId

  return (
    <div className="px-4 py-3" data-testid="alert-destination-row">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-label={meta.label} />
            <span className="text-[13px] font-semibold">{destination.name}</span>
            <Badge variant="neutral">{meta.label}</Badge>
            {paused ? (
              <PausedBadge />
            ) : requiredPlan ? (
              <Badge variant="warning" data-testid="destination-needs-plan">
                Not delivering · needs {PLANS[requiredPlan].name}
              </Badge>
            ) : !destination.enabled ? (
              <Badge variant="neutral">Disabled</Badge>
            ) : otherWorkspace ? (
              <Badge variant="warning" data-testid="destination-other-workspace">
                Not delivering · channel is in another Slack workspace
              </Badge>
            ) : null}
            <span className="text-xs text-muted-foreground">
              {inUse
                ? `In use by ${destination.inUseByRuleCount} rule${destination.inUseByRuleCount === 1 ? '' : 's'}`
                : 'Not in use'}
            </span>
          </div>
          <div className="mt-1 truncate pl-6 font-mono text-xs text-muted-foreground">
            {destinationTargetSummary(destination)}
            {destination.type === 'webhook' && destination.secretConfigured
              ? ` · secret …${destination.secretLast4 ?? ''}`
              : ''}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {onTest ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onTest}
              disabled={isTesting || !destination.enabled}
            >
              {isTesting ? 'Testing...' : 'Test'}
            </Button>
          ) : null}
          {canManage ? (
            <Button type="button" variant="outline" size="xs" onClick={onEdit}>
              Edit
            </Button>
          ) : null}
          {!canManage ? null : inUse ? (
            <TooltipProvider delayDuration={200}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <Button type="button" variant="ghost" size="xs" disabled>
                      Delete
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent className="max-w-56">
                  Referenced by {destination.inUseByRuleCount} alert rule
                  {destination.inUseByRuleCount === 1 ? '' : 's'} — remove it from those rules
                  first.
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <Button type="button" variant="ghost" size="xs" onClick={onDelete}>
              Delete
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

interface SlackAvailability {
  /** The deployment has Slack app credentials. */
  configured: boolean
  /** The organization's Slack workspace is connected and active. */
  connected: boolean
  /** The member may connect Slack (owners and admins). */
  canManage: boolean
  /** The Slack status request failed, so the other fields are unknown. */
  loadFailed: boolean
  retry: () => void
}

function CreateDestinationDialog({
  open,
  onOpenChange,
  linearConnected,
  slack,
  isSaving,
  onCreate,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  linearConnected: boolean
  slack: SlackAvailability
  isSaving: boolean
  onCreate: (input: AlertDestinationCreateInput) => Promise<void>
}) {
  const [type, setType] = useState<AlertDestinationType | null>(null)
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [signingSecret, setSigningSecret] = useState('')
  const [emailTarget, setEmailTarget] = useState('')
  const [linearConfig, setLinearConfig] = useState<LinearDestinationConfig>({})
  const [slackConfig, setSlackConfig] = useState<Partial<SlackDestinationConfig>>(
    DEFAULT_SLACK_DESTINATION_CONFIG
  )
  const [routingKey, setRoutingKey] = useState('')
  const [region, setRegion] = useState<PagerDutyRegion>('us')
  const entitlement = useEntitlement()
  const atLimit = entitlement.capacity('alerts.destinations').atLimit
  const lockedPlan = (candidate: AlertDestinationType) => {
    const feature = featureForDeliveryType(candidate)
    return feature ? entitlement.feature(feature).requiredPlan : null
  }
  // The lowest plan that unlocks a locked destination type, if any is locked.
  const unlockPlan = (Object.keys(TYPE_META) as AlertDestinationType[])
    .map(lockedPlan)
    .reduce<PlanCode | null>(
      (lowest, plan) =>
        plan !== null && (lowest === null || comparePlans(plan, lowest) < 0) ? plan : lowest,
      null
    )

  const reset = () => {
    setType(null)
    setName('')
    setUrl('')
    setSigningSecret('')
    setEmailTarget('')
    setLinearConfig({})
    setSlackConfig(DEFAULT_SLACK_DESTINATION_CONFIG)
    setRoutingKey('')
    setRegion('us')
  }

  async function handleSubmit() {
    if (!type) return
    if (type === 'webhook') {
      await onCreate({
        type: 'webhook',
        name: name.trim(),
        url: url.trim(),
        signingSecret: signingSecret.trim() || undefined,
      })
    } else if (type === 'email') {
      await onCreate({ type: 'email', name: name.trim(), config: { target: emailTarget.trim() } })
    } else if (type === 'slack') {
      if (!slackConfig.channelId) return
      await onCreate({
        type: 'slack',
        name: name.trim() || slackDestinationName(slackConfig),
        config: { ...slackConfig, channelId: slackConfig.channelId },
      })
    } else if (type === 'pagerduty') {
      await onCreate({
        type: 'pagerduty',
        name: name.trim() || 'PagerDuty',
        routingKey: routingKey.trim(),
        config: { region },
      })
    } else {
      await onCreate({ type: 'linear', name: name.trim(), config: linearConfig })
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (!next) reset()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add destination</DialogTitle>
          <DialogDescription>
            {type
              ? TYPE_META[type].description
              : 'Choose where alert incidents should be delivered.'}
          </DialogDescription>
        </DialogHeader>

        {type === null ? (
          <div className="grid gap-3">
            <LimitReachedNote limit="alerts.destinations" />
            {(Object.keys(TYPE_META) as AlertDestinationType[]).map((candidate) => {
              const meta = TYPE_META[candidate]
              const Icon = meta.icon
              // The plan comes first: connecting Linear is itself a paid step,
              // so "connect it first" would send a Free organization nowhere.
              const requiredPlan = lockedPlan(candidate)
              if (candidate === 'slack' && !requiredPlan && !atLimit && !slack.connected) {
                return (
                  <SlackTypeNeedsConnection
                    key={candidate}
                    configured={slack.configured}
                    canManage={slack.canManage}
                    loadFailed={slack.loadFailed}
                    onRetry={slack.retry}
                  />
                )
              }
              const needsLinear = !requiredPlan && candidate === 'linear' && !linearConnected
              const disabled = atLimit || Boolean(requiredPlan) || needsLinear

              return (
                <button
                  key={candidate}
                  type="button"
                  className="flex items-start gap-3 rounded-md border bg-background px-4 py-3 text-left transition-colors hover:border-foreground/40 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => setType(candidate)}
                  disabled={disabled}
                  data-testid={`destination-type-${candidate}`}
                >
                  <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 text-sm font-semibold">
                      {meta.label}
                      {requiredPlan ? <PlanBadge plan={requiredPlan} /> : null}
                    </span>
                    <span className="mt-0.5 block text-sm text-muted-foreground">
                      {requiredPlan
                        ? `Included in the ${PLANS[requiredPlan].name} plan and above.`
                        : needsLinear
                          ? 'Connect the Linear integration under Settings → Integrations first.'
                          : meta.description}
                    </span>
                  </span>
                </button>
              )
            })}
            {unlockPlan && !atLimit ? (
              <p className="text-sm text-muted-foreground" data-testid="destination-upgrade-step">
                <UpgradeNextStep plan={unlockPlan} />
              </p>
            ) : null}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="destination-name">Name</Label>
              <Input
                id="destination-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={
                  type === 'webhook'
                    ? 'On-call pipeline'
                    : type === 'email'
                      ? 'Ops inbox'
                      : type === 'slack'
                        ? slackDestinationName(slackConfig)
                        : type === 'pagerduty'
                          ? 'PagerDuty'
                          : 'Linear triage'
                }
              />
            </div>

            {type === 'webhook' ? (
              <>
                <div className="space-y-2">
                  <Label htmlFor="destination-url">URL</Label>
                  <Input
                    id="destination-url"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://example.com/webhooks/durabull"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="destination-secret">Signing secret</Label>
                  <SecretInput
                    id="destination-secret"
                    value={signingSecret}
                    onChange={(event) => setSigningSecret(event.target.value)}
                    placeholder="Optional signing secret (min 16 characters)"
                  />
                </div>
              </>
            ) : null}

            {type === 'email' ? (
              <div className="space-y-2">
                <Label htmlFor="destination-email">Recipient email</Label>
                <Input
                  id="destination-email"
                  value={emailTarget}
                  onChange={(event) => setEmailTarget(event.target.value)}
                  placeholder="oncall@example.com"
                />
              </div>
            ) : null}

            {type === 'linear' ? (
              <LinearConfigFields
                config={linearConfig}
                onChange={setLinearConfig}
                enabled={linearConnected}
              />
            ) : null}

            {type === 'slack' ? (
              <SlackDestinationFields config={slackConfig} onChange={setSlackConfig} />
            ) : null}

            {type === 'pagerduty' ? (
              <PagerDutyDestinationFields
                routingKey={routingKey}
                onRoutingKeyChange={setRoutingKey}
                region={region}
                onRegionChange={setRegion}
              />
            ) : null}
          </div>
        )}

        <DialogFooter>
          {type !== null ? (
            <Button type="button" variant="ghost" onClick={() => setType(null)}>
              Back
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {type !== null ? (
            <Button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={
                isSaving ||
                (type === 'slack' && !slackConfig.channelId) ||
                (type === 'pagerduty' && !routingKey.trim())
              }
            >
              {isSaving ? 'Creating...' : 'Create destination'}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EditDestinationDialog({
  destination,
  linearConnected,
  isSaving,
  onOpenChange,
  onSave,
}: {
  destination: AlertDestinationRecord
  linearConnected: boolean
  isSaving: boolean
  onOpenChange: (open: boolean) => void
  onSave: (input: AlertDestinationUpdateInput) => Promise<void>
}) {
  const [name, setName] = useState(destination.name)
  const [url, setUrl] = useState(destination.url ?? '')
  const [signingSecret, setSigningSecret] = useState('')
  const [emailTarget, setEmailTarget] = useState(() => {
    const target = destination.config.target
    return typeof target === 'string' ? target : ''
  })
  const [linearConfig, setLinearConfig] = useState<LinearDestinationConfig>(
    () => destination.config as LinearDestinationConfig
  )
  const [slackConfig, setSlackConfig] = useState<Partial<SlackDestinationConfig>>(
    () => destination.config as Partial<SlackDestinationConfig>
  )
  const [routingKey, setRoutingKey] = useState('')
  const [region, setRegion] = useState<PagerDutyRegion>(
    destination.config.region === 'eu' ? 'eu' : 'us'
  )
  const [enabled, setEnabled] = useState(destination.enabled)

  async function handleSubmit() {
    const input: AlertDestinationUpdateInput = { name: name.trim(), enabled }
    if (destination.type === 'webhook') {
      input.url = url.trim()
      if (signingSecret.trim()) input.signingSecret = signingSecret.trim()
    }
    if (destination.type === 'email') {
      input.config = { target: emailTarget.trim() }
    }
    if (destination.type === 'linear') {
      input.config = linearConfig as Record<string, unknown>
    }
    if (destination.type === 'slack') {
      input.config = slackConfig as Record<string, unknown>
    }
    if (destination.type === 'pagerduty') {
      input.config = { region }
      if (routingKey.trim()) input.routingKey = routingKey.trim()
    }
    await onSave(input)
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit destination</DialogTitle>
          <DialogDescription>
            Changes apply to every rule routing to {destination.name}.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="edit-destination-name">Name</Label>
            <Input
              id="edit-destination-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          {destination.type === 'webhook' ? (
            <>
              <div className="space-y-2">
                <Label htmlFor="edit-destination-url">URL</Label>
                <Input
                  id="edit-destination-url"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="edit-destination-secret">Signing secret</Label>
                <SecretInput
                  id="edit-destination-secret"
                  value={signingSecret}
                  onChange={(event) => setSigningSecret(event.target.value)}
                  placeholder={
                    destination.secretConfigured
                      ? `Leave blank to keep existing (…${destination.secretLast4 ?? ''})`
                      : 'Optional signing secret (min 16 characters)'
                  }
                />
              </div>
            </>
          ) : null}

          {destination.type === 'email' ? (
            <div className="space-y-2">
              <Label htmlFor="edit-destination-email">Recipient email</Label>
              <Input
                id="edit-destination-email"
                value={emailTarget}
                onChange={(event) => setEmailTarget(event.target.value)}
              />
            </div>
          ) : null}

          {destination.type === 'linear' ? (
            <LinearConfigFields
              config={linearConfig}
              onChange={setLinearConfig}
              enabled={linearConnected}
            />
          ) : null}

          {destination.type === 'slack' ? (
            <SlackDestinationFields
              config={slackConfig}
              onChange={setSlackConfig}
              idPrefix="edit-slack-destination"
            />
          ) : null}

          {destination.type === 'pagerduty' ? (
            <PagerDutyDestinationFields
              routingKey={routingKey}
              onRoutingKeyChange={setRoutingKey}
              region={region}
              onRegionChange={setRegion}
              savedKeyLast4={destination.secretLast4 ?? ''}
              idPrefix="edit-pagerduty-destination"
            />
          ) : null}

          <div className="space-y-2">
            <Label>Status</Label>
            <div className="inline-flex rounded-md border bg-background">
              <button
                type="button"
                className={
                  enabled
                    ? 'bg-foreground px-4 py-2 text-sm text-background'
                    : 'px-4 py-2 text-sm text-muted-foreground hover:text-foreground'
                }
                onClick={() => setEnabled(true)}
              >
                Enabled
              </button>
              <button
                type="button"
                className={
                  !enabled
                    ? 'border-l bg-foreground px-4 py-2 text-sm text-background'
                    : 'border-l px-4 py-2 text-sm text-muted-foreground hover:text-foreground'
                }
                onClick={() => setEnabled(false)}
              >
                Disabled
              </button>
            </div>
            <p className="text-sm text-muted-foreground">
              Destinations still referenced by rules cannot be disabled.
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void handleSubmit()} disabled={isSaving}>
            {isSaving ? 'Saving...' : 'Save changes'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Slack in the type picker before the workspace is connected: says why and offers to connect. */
function SlackTypeNeedsConnection({
  configured,
  canManage,
  loadFailed = false,
  onRetry,
}: {
  configured: boolean
  canManage: boolean
  loadFailed?: boolean
  onRetry?: () => void
}) {
  return (
    <div
      className="flex items-start gap-3 rounded-md border bg-background px-4 py-3"
      data-testid="destination-type-slack"
    >
      <SlackLogo className="mt-0.5 h-4 w-4 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-2">
        <span className="block text-sm font-semibold">Slack</span>
        <span className="block text-sm text-muted-foreground">
          {loadFailed
            ? 'Could not check the Slack connection.'
            : !configured
              ? 'Slack is not set up on this Durabull server yet. See Settings → Integrations.'
              : canManage
                ? 'Connect your Slack workspace to choose a channel.'
                : 'Ask an organization owner or admin to connect Slack, then pick a channel here.'}
        </span>
        {loadFailed ? (
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            Retry
          </Button>
        ) : configured && canManage ? (
          <SlackConnectButton returnTo="destinations" variant="outline" />
        ) : null}
      </div>
    </div>
  )
}

const LINEAR_PRIORITY_OPTIONS = [
  { value: '', label: 'Org default' },
  { value: '0', label: '0 — None' },
  { value: '1', label: '1 — Urgent' },
  { value: '2', label: '2 — High' },
  { value: '3', label: '3 — Medium' },
  { value: '4', label: '4 — Low' },
]

function LinearConfigFields({
  config,
  onChange,
  enabled,
}: {
  config: LinearDestinationConfig
  onChange: (config: LinearDestinationConfig) => void
  enabled: boolean
}) {
  const metadataQuery = useLinearMetadata(enabled)
  const metadata = metadataQuery.data

  if (!enabled) {
    return (
      <p className="rounded-md border bg-muted/40 px-3 py-3 text-sm text-muted-foreground">
        Connect the Linear integration to configure per-destination overrides.
      </p>
    )
  }

  if (metadataQuery.isLoading) {
    return <p className="text-sm text-muted-foreground">Loading Linear metadata...</p>
  }

  if (!metadata) {
    return (
      <p className="text-sm text-muted-foreground">
        Linear metadata is unavailable right now — this destination uses the organization defaults.
      </p>
    )
  }

  const states = config.teamId
    ? metadata.states.filter((state) => state.teamId === config.teamId)
    : metadata.states

  const setField = <K extends keyof LinearDestinationConfig>(
    key: K,
    value: LinearDestinationConfig[K] | undefined
  ) => {
    const next = { ...config }
    if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
      delete next[key]
    } else {
      next[key] = value
    }
    onChange(next)
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Optional overrides — blank fields fall back to the organization integration defaults.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="linear-destination-team">Team</Label>
          <Select
            id="linear-destination-team"
            value={config.teamId ?? ''}
            onChange={(event) => {
              const next = { ...config }
              if (event.target.value) {
                next.teamId = event.target.value
              } else {
                delete next.teamId
              }
              delete next.stateId
              onChange(next)
            }}
          >
            <option value="">Org default</option>
            {metadata.teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name} ({team.key})
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-2">
          <Label htmlFor="linear-destination-project">Project</Label>
          <Select
            id="linear-destination-project"
            value={config.projectId ?? ''}
            onChange={(event) => setField('projectId', event.target.value || undefined)}
          >
            <option value="">Org default</option>
            {metadata.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-2">
          <Label htmlFor="linear-destination-assignee">Assignee</Label>
          <Select
            id="linear-destination-assignee"
            value={config.assigneeId ?? ''}
            onChange={(event) => setField('assigneeId', event.target.value || undefined)}
          >
            <option value="">Org default</option>
            {metadata.users.map((linearUser) => (
              <option key={linearUser.id} value={linearUser.id}>
                {linearUser.name}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-2">
          <Label htmlFor="linear-destination-state">State</Label>
          <Select
            id="linear-destination-state"
            value={config.stateId ?? ''}
            onChange={(event) => setField('stateId', event.target.value || undefined)}
          >
            <option value="">Org default</option>
            {states.map((state) => (
              <option key={state.id} value={state.id}>
                {state.name}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-2">
          <Label htmlFor="linear-destination-priority">Priority</Label>
          <Select
            id="linear-destination-priority"
            value={config.priority !== undefined ? String(config.priority) : ''}
            onChange={(event) =>
              setField(
                'priority',
                event.target.value === '' ? undefined : Number.parseInt(event.target.value, 10)
              )
            }
          >
            {LINEAR_PRIORITY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-2">
          <Label htmlFor="linear-destination-labels">Labels</Label>
          <Select
            id="linear-destination-labels"
            value=""
            onChange={(event) => {
              const labelId = event.target.value
              const labelIds = config.labelIds ?? []
              if (!labelId || labelIds.includes(labelId)) return
              setField('labelIds', [...labelIds, labelId])
            }}
          >
            <option value="">Add a label…</option>
            {metadata.labels
              .filter((label) => !(config.labelIds ?? []).includes(label.id))
              .map((label) => (
                <option key={label.id} value={label.id}>
                  {label.name}
                </option>
              ))}
          </Select>
          {(config.labelIds ?? []).length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {metadata.labels
                .filter((label) => (config.labelIds ?? []).includes(label.id))
                .map((label) => (
                  <Badge key={label.id} variant="outline" className="gap-1">
                    {label.name}
                    <button
                      type="button"
                      className="ml-0.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground"
                      onClick={() =>
                        setField(
                          'labelIds',
                          (config.labelIds ?? []).filter((id) => id !== label.id)
                        )
                      }
                      aria-label={`Remove label ${label.name}`}
                    >
                      ×
                    </button>
                  </Badge>
                ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
