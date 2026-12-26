import { Loader2 } from 'lucide-react'
import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Panel } from '@/components/ui/section'
import { Skeleton } from '@/components/ui/skeleton'
import { useUpdateWeeklyEmail, useWeeklyEmail } from '@/hooks/use-weekly-email'

/** One person's choice about the weekly summary, for all of their organizations. */
export function WeeklyEmailCard() {
  const id = useId()
  const { data, isPending, isFetching, refetch } = useWeeklyEmail()
  const update = useUpdateWeeklyEmail()

  if (isPending) {
    return (
      <Panel className="p-4" role="status" aria-label="Loading notification settings">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="mt-2 h-4 w-full max-w-md" />
      </Panel>
    )
  }

  if (!data) {
    return (
      <Panel className="flex flex-wrap items-center justify-between gap-3 p-4">
        <p role="alert" className="text-[13px]">
          Could not load your notification settings.
        </p>
        <Button variant="outline" size="xs" onClick={() => refetch()} disabled={isFetching}>
          Try again
        </Button>
      </Panel>
    )
  }

  if (!data.enabled) {
    return (
      <Panel className="p-4">
        <p className="text-[13px] text-muted-foreground">This server sends no weekly summary.</p>
      </Panel>
    )
  }

  // Shows the choice while it is being saved, and what is stored if that fails.
  const checked = update.isPending ? update.variables : data.subscribed
  return (
    <Panel className="p-4">
      <div className="flex items-start gap-3">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={update.isPending}
          aria-describedby={`${id}-description`}
          onChange={(event) => update.mutate(event.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 rounded-[4px] border-input accent-foreground"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <Label htmlFor={id} className="flex items-center gap-2 text-[13px] font-medium">
            Weekly summary
            {update.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden />
            ) : null}
          </Label>
          <p id={`${id}-description`} className="text-[13px] leading-5 text-muted-foreground">
            Jobs, failures, backlog and incidents of the past week, by email on Mondays. Goes to
            owners and admins, once for each of their organizations. This setting covers all of
            them.
          </p>
          {data.emailVerified ? null : (
            <p className="text-[13px] leading-5">
              Your email address is not verified, so no summary is sent to it.
            </p>
          )}
          {update.isError ? (
            <p role="alert" className="text-[13px] leading-5 text-status-danger">
              Could not save. Your setting has not changed.
            </p>
          ) : null}
        </div>
      </div>
    </Panel>
  )
}
