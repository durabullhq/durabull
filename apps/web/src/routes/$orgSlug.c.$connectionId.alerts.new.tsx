import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { zodValidator } from '@tanstack/zod-adapter'
import { toast } from 'sonner'
import { z } from 'zod'
import { UnknownRuleTypeNotice } from '@/components/alerts/alert-primitives'
import {
  AlertRuleBuilder,
  AlertRuleBuilderSkeleton,
} from '@/components/alerts/alert-rule-builder-v2'
import { isEditableRule } from '@/components/alerts/alert-rule-form'
import { useConnection } from '@/components/connection-provider'
import { Button } from '@/components/ui/button'
import { RoleLoadError, ViewOnlyPage } from '@/components/view-only'
import {
  useConnectionAlertRules,
  useCreateAlertRule,
  useLinearIntegration,
} from '@/hooks/use-alerts'
import { useEntitlement } from '@/hooks/use-entitlement'
import { useQueues } from '@/hooks/use-queues'
import { limitDenial } from '@/lib/billing'

// `template` preselects a rule template; `from` duplicates an existing rule.
const createAlertRuleSearchSchema = z.object({
  template: z.string().optional().catch(undefined),
  from: z.string().optional().catch(undefined),
})

export const Route = createFileRoute('/$orgSlug/c/$connectionId/alerts/new')({
  validateSearch: zodValidator(createAlertRuleSearchSchema),
  component: CreateAlertRuleRoute,
})

export function CreateAlertRuleRoute() {
  const { orgSlug, connectionId } = Route.useParams()
  const { template, from } = Route.useSearch()
  const navigate = useNavigate()
  const { currentConnection, canOperate, error: roleError } = useConnection()
  const queuesQuery = useQueues({ pageSize: 100 })
  const createRuleMutation = useCreateAlertRule(connectionId)
  const linearIntegrationQuery = useLinearIntegration()
  const rulesQuery = useConnectionAlertRules(from ? connectionId : undefined)
  const entitlement = useEntitlement()

  if (canOperate === false) {
    return (
      <ViewOnlyPage
        title="You cannot create alert rules"
        backTo={`/${orgSlug}/c/${connectionId}/alerts/rules`}
      />
    )
  }

  if (canOperate === undefined && roleError) return <RoleLoadError message={roleError.message} />
  if (canOperate === undefined || (from && rulesQuery.isLoading)) {
    return <AlertRuleBuilderSkeleton />
  }

  const duplicateFrom = from
    ? ((rulesQuery.data?.rules ?? []).find((candidate) => candidate.id === from) ?? null)
    : null

  // Surface duplication failures instead of silently opening a blank draft.
  if (from && (rulesQuery.isError || (!rulesQuery.isLoading && !duplicateFrom))) {
    return (
      <div className="mx-auto max-w-3xl rounded-lg border border-destructive/30 bg-destructive/5 px-6 py-8 text-center">
        <h2 className="text-lg font-semibold">Unable to load the rule to duplicate</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {rulesQuery.isError
            ? 'Fetching alert rules failed. Retry, or start a new rule from scratch.'
            : 'The rule may have been deleted. Start a new rule from scratch instead.'}
        </p>
        <div className="mt-4 flex justify-center gap-2">
          {rulesQuery.isError ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void rulesQuery.refetch()}
            >
              Retry
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              void navigate({
                to: '/$orgSlug/c/$connectionId/alerts/new',
                params: { orgSlug, connectionId },
                search: {},
                replace: true,
              })
            }
          >
            Start from scratch
          </Button>
        </div>
      </div>
    )
  }

  if (duplicateFrom && !isEditableRule(duplicateFrom)) return <UnknownRuleTypeNotice />

  return (
    <AlertRuleBuilder
      mode="create"
      key={`create-${connectionId}-${template ?? ''}-${from ?? ''}`}
      orgSlug={orgSlug}
      connectionId={connectionId}
      connectionName={currentConnection?.name}
      availableQueues={(queuesQuery.data?.queues ?? []).map((queue) => queue.name)}
      duplicateFrom={duplicateFrom}
      initialTemplateKey={template}
      isSaving={createRuleMutation.isPending}
      linearIntegrationConfigured={
        linearIntegrationQuery.data?.integration?.validationStatus === 'valid'
      }
      onSave={async (inputs) => {
        // One builder can create several rules. Check that all of them fit
        // the plan first, so a limit never leaves half of them created.
        const adding = inputs.filter((input) => input.enabled !== false).length
        // Rules saved disabled use no allowance, even above a limit after a downgrade.
        if (adding > 0 && !entitlement.canAdd('alerts.enabled', adding)) {
          throw limitDenial('alerts.enabled', entitlement.capacity('alerts.enabled'), adding)
        }
        for (const input of inputs) {
          await createRuleMutation.mutateAsync(input)
        }

        const ruleCount = inputs.length
        const primaryRuleName = inputs[0]?.name ?? 'Alert rule'

        toast.success(ruleCount === 1 ? 'Alert rule created' : 'Alert rules created', {
          description:
            ruleCount === 1
              ? `${primaryRuleName} is now being evaluated in the background.`
              : `${ruleCount} queue-scoped alert rules were created from this builder.`,
        })

        navigate({
          to: '/$orgSlug/c/$connectionId/alerts/rules',
          params: { orgSlug, connectionId },
        })
      }}
    />
  )
}
