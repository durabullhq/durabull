import { trackEvent } from '@durabull/analytics/browser'
import { AnalyticsEvents } from '@durabull/analytics/events'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { AlertCircle, ArrowLeft } from 'lucide-react'
import { useCallback, useEffect, useMemo } from 'react'
import { toast } from 'sonner'
import { useAppTopBar } from '@/components/app-top-bar'
import { useConnection } from '@/components/connection-provider'
import { PageTitle } from '@/components/page-title'
import { ScheduledJobForm } from '@/components/scheduled-job-form'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { RoleLoadError, ViewOnlyPage } from '@/components/view-only'
import { useCreateScheduledJob, useQueueScheduledJobs } from '@/hooks/use-queues'
import { ApiError, isQueueNotFound } from '@/lib/api'

export const Route = createFileRoute(
  '/$orgSlug/c/$connectionId/queues/$queueName_/scheduled-jobs/new'
)({
  component: NewScheduledJobPage,
})

function NewScheduledJobPage() {
  const { orgSlug, connectionId, queueName } = Route.useParams()
  const navigate = useNavigate()
  const { data: scheduledJobs, error: queueError } = useQueueScheduledJobs(queueName)
  const createScheduledJobMutation = useCreateScheduledJob()
  const { canOperate, error: roleError } = useConnection()

  useEffect(() => {
    trackEvent(AnalyticsEvents.SCHEDULED_JOB_CREATED, {
      queue_name: queueName,
      action: 'page_viewed',
    })
  }, [queueName])

  const handleBack = useCallback(() => {
    navigate({
      to: '/$orgSlug/c/$connectionId/queues/$queueName',
      params: { orgSlug, connectionId, queueName },
      search: {
        section: 'jobs',
        tab: 'scheduled',
        status: '',
        jobId: '',
        hideScheduled: 0,
        page: 1,
      },
    })
  }, [connectionId, navigate, orgSlug, queueName])

  const topBarConfig = useMemo(
    () => ({
      left: (
        <PageTitle
          title="New schedule"
          crumbs={[
            { label: 'Scheduled Jobs', to: `/${orgSlug}/c/${connectionId}/scheduled-jobs` },
            {
              label: queueName,
              to: `/${orgSlug}/c/${connectionId}/queues/${encodeURIComponent(queueName)}`,
            },
          ]}
        />
      ),
    }),
    [connectionId, orgSlug, queueName]
  )

  useAppTopBar(topBarConfig)

  if (queueError && isQueueNotFound(queueError)) {
    return (
      <EmptyState
        icon={AlertCircle}
        tone="danger"
        title="Queue not found"
        description={queueError.message}
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              navigate({ to: '/$orgSlug/c/$connectionId', params: { orgSlug, connectionId } })
            }
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Back to queues
          </Button>
        }
      />
    )
  }
  if (canOperate === undefined && roleError) return <RoleLoadError message={roleError.message} />
  if (canOperate === undefined) return null
  if (canOperate === false) {
    return (
      <ViewOnlyPage
        title="You cannot create schedules"
        backTo={`/${orgSlug}/c/${connectionId}/scheduled-jobs`}
      />
    )
  }

  return (
    <ScheduledJobForm
      mode="create"
      queueName={queueName}
      existingSchedulerIds={scheduledJobs?.scheduledJobs.map((job) => job.schedulerId) ?? []}
      isSubmitting={createScheduledJobMutation.isPending}
      onCancel={handleBack}
      onSubmit={async (payload) => {
        try {
          const result = await createScheduledJobMutation.mutateAsync({
            queueName,
            ...payload,
          })

          toast.success('Scheduled job created', {
            description: `Scheduler ID: ${result.scheduler.schedulerId}`,
          })

          navigate({
            to: '/$orgSlug/c/$connectionId/queues/$queueName/scheduled-jobs/$schedulerId',
            params: {
              orgSlug,
              connectionId,
              queueName,
              schedulerId: result.scheduler.schedulerId,
            },
            replace: true,
          })
        } catch (error) {
          if (error instanceof ApiError && error.status === 429) {
            return
          }

          const message =
            error instanceof Error && error.message
              ? error.message
              : 'Unable to create the scheduled job.'

          toast.error('Failed to create scheduled job', {
            description: message,
          })
        }
      }}
    />
  )
}
