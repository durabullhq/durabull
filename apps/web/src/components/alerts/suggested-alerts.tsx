import { trackEvent } from '@durabull/analytics/browser'
import { AnalyticsEvents } from '@durabull/analytics/events'
import { featureForDeliveryType, requiredPlanForLimit } from '@durabull/api-client/billing'
import { Link } from '@tanstack/react-router'
import { BellOff, BellRing, Check, Loader2 } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  createDestinationNotificationRouteDraft,
  createNotificationRouteDraft,
  type NotificationRouteDraft,
  serializeAlertRuleDraft,
} from '@/components/alerts/alert-rule-form'
import { LimitReachedNote, UpgradeNextStep } from '@/components/billing/plan-access'
import { useConnection } from '@/components/connection-provider'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  type AlertDestinationType,
  useAlertDestinations,
  useConnectionAlertRules,
  useCreateAlertRule,
  useSuggestedAlertFacts,
} from '@/hooks/use-alerts'
import { useAppConfig } from '@/hooks/use-app-config'
import { useAuth } from '@/hooks/use-auth'
import { useEntitlement } from '@/hooks/use-entitlement'
import { isPlanDenial } from '@/lib/api'
import { isUsableConnection } from '@/lib/connection-usable'
import {
  areAlertRulesKnown,
  areSuggestedAlertsDismissed,
  buildSuggestedAlerts,
  type SuggestedAlert,
  type SuggestedAlertFacts,
  setAlertRulesKnown,
  setSuggestedAlertsDismissed,
} from '@/lib/suggested-alerts'
import { cn } from '@/lib/utils'

const TITLE = 'Suggested alerts'
const INTRO = 'Turn on the ones you want; you can change them later.'
/** Longest wait for the answer whether there is an offer, once the queues are known. */
const DECISION_LIMIT_MS = 300
const TOUCH_HEIGHT = 'pointer-coarse:h-10'
const WAITS_FOR_DISCOVERY = 'You can choose alerts when discovery is done.'

interface SuggestedAlertsProps {
  orgSlug: string
  connectionId: string
  /** `queues` is one line that opens a dialog; the alert pages show the choices in place. */
  placement: 'queues' | 'incidents' | 'rules'
  /** Set once the connection's queues are known. The offer then stays, whatever reloads. */
  ready?: boolean
  /** The queues are still being discovered, so what the choices are based on is incomplete. */
  discovering?: boolean
  className?: string
  onShownChange?: (shown: boolean) => void
  /**
   * What the offer stands above. While it is undecided whether there is an offer, show a loading
   * state: whatever is visible by then must not be pushed down.
   */
  children?: (isUndecided: boolean) => React.ReactNode
}

/**
 * Offers a few alert rules for a connection that has none. Nothing is created
 * until the user confirms. Mount it with the connection id as its key.
 */
export function SuggestedAlerts({
  orgSlug,
  connectionId,
  placement,
  ready = true,
  discovering = false,
  className,
  onShownChange,
  children,
}: SuggestedAlertsProps) {
  const connection = useConnection()
  const { capacity, isLoading: planLoading } = useEntitlement()
  const [dismissed, setDismissed] = useState(() => areSuggestedAlertsDismissed(connectionId))
  const [wasReady, setWasReady] = useState(ready)
  // Once the user has started, the offer stays although the first created rule ends "no rules".
  const [engaged, setEngaged] = useState(false)
  const isRunning = useRef(false)
  // Not offered again before the reloaded rule list shows what was just created.
  const [finished, setFinished] = useState(false)
  const titleId = useId()
  const chooseRef = useRef<HTMLButtonElement>(null)
  const showAgainRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  // Set when the element with the focus is about to go away.
  const moveFocus = useRef(false)

  if (ready && !wasReady) setWasReady(true)

  const thisConnection = connection.connections.find((candidate) => candidate.id === connectionId)
  const mayCreate =
    thisConnection !== undefined &&
    isUsableConnection(thisConnection) &&
    // Provided once roles that may only look exist; undefined means there are none.
    (connection as { canOperate?: boolean }).canOperate !== false
  const wanted = mayCreate && (!dismissed || placement === 'rules')
  // Asked for before the queues are known, so that the banner can appear together with them.
  const rulesQuery = useConnectionAlertRules(wanted ? connectionId : undefined)
  const hasNoRules = wanted && wasReady && rulesQuery.data?.rules.length === 0
  // A full plan is explained where alerts are managed, not on top of the queues.
  const isFull = placement === 'queues' && capacity('alerts.enabled').remaining === 0
  const offered = !finished && (engaged || (hasNoRules && !dismissed && !planLoading && !isFull))

  // Decided once, when the queues are about to appear. An offer that comes later must not move them.
  const [isLate, setIsLate] = useState<boolean | null>(null)
  const [hadRules] = useState(() => areAlertRulesKnown(connectionId))
  const [waitedEnough, setWaitedEnough] = useState(false)
  const ruleCount = rulesQuery.data?.rules.length
  const mayStillCome =
    wanted &&
    !dismissed &&
    !hadRules &&
    // The next try after a failure takes too long to wait for.
    (ruleCount === undefined ? rulesQuery.failureCount === 0 : ruleCount === 0 && planLoading)
  if (wasReady && isLate === null && (waitedEnough || !mayStillCome)) setIsLate(!offered)
  const isUndecided = wasReady && isLate === null
  useEffect(() => {
    if (!isUndecided) return
    const timer = setTimeout(() => setWaitedEnough(true), DECISION_LIMIT_MS)
    return () => clearTimeout(timer)
  }, [isUndecided])
  useEffect(() => {
    if (ruleCount !== undefined) setAlertRulesKnown(connectionId, ruleCount > 0)
  }, [connectionId, ruleCount])

  // Before the browser paints, so that the page never shows two next steps.
  useLayoutEffect(() => onShownChange?.(offered), [offered, onShownChange])

  const reported = useRef(false)
  useEffect(() => {
    if (!offered || reported.current) return
    reported.current = true
    trackEvent(AnalyticsEvents.SUGGESTED_ALERTS_SHOWN, { page: placement })
  }, [offered, placement])

  /** Without this, keyboard users start again at the top of the document. */
  const focusWhatIsLeft = () => {
    const target =
      chooseRef.current ??
      showAgainRef.current ??
      panelRef.current ??
      document.querySelector<HTMLElement>('main')
    if (!target) return
    if (target.tabIndex < 0) target.tabIndex = -1
    target.focus({ preventScroll: true })
  }
  useEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    focusWhatIsLeft()
  })

  const finish = () => {
    moveFocus.current = true
    setFinished(true)
  }

  const dismiss = () => {
    moveFocus.current = true
    setSuggestedAlertsDismissed(connectionId, true)
    setDismissed(true)
    setEngaged(false)
    trackEvent(AnalyticsEvents.SUGGESTED_ALERTS_DISMISSED, { page: placement })
  }

  const intro = hasNoRules ? `This connection has no alert rules yet. ${INTRO}` : INTRO

  const form = offered ? (
    <SuggestedAlertsForm
      orgSlug={orgSlug}
      connectionId={connectionId}
      placement={placement}
      onRunningChange={(running) => {
        if (running) setEngaged(true)
        isRunning.current = running
      }}
      onNotNow={dismiss}
      onFinished={finish}
    />
  ) : null

  let offer: React.ReactNode = null
  if (!offered) {
    if (placement === 'rules' && hasNoRules && dismissed) {
      offer = (
        <Button
          ref={showAgainRef}
          type="button"
          variant="outline"
          size="xs"
          className={cn(TOUCH_HEIGHT, className)}
          onClick={() => {
            moveFocus.current = true
            setSuggestedAlertsDismissed(connectionId, false)
            setDismissed(false)
          }}
        >
          <BellRing className="h-3.5 w-3.5" aria-hidden />
          Show suggested alerts
        </Button>
      )
    }
  } else if (placement !== 'queues') {
    offer = (
      <section
        ref={panelRef}
        aria-labelledby={titleId}
        className={cn('rounded-lg border bg-card px-4 py-4 outline-none sm:px-5', className)}
      >
        <h2 id={titleId} className="text-sm font-semibold tracking-tight">
          {TITLE}
        </h2>
        <p className="mb-4 mt-0.5 text-[13px] leading-5 text-muted-foreground">{intro}</p>
        {form}
      </section>
    )
  } else {
    offer = (
      <SuggestedAlertsBanner
        isLate={isLate === true}
        discovering={discovering}
        chooseRef={chooseRef}
        className={className}
        onOpen={() => setEngaged(true)}
        onNotNow={dismiss}
      >
        <Dialog
          open={engaged}
          onOpenChange={(open) => {
            // Closing half way would hide which alerts were turned on.
            if (open || isRunning.current) return
            // Some were turned on: the offer is over. Otherwise it waits on the page.
            if (hasNoRules) setEngaged(false)
            else finish()
          }}
        >
          <DialogContent
            // The choices scroll between the header and the buttons, so that both stay in view.
            className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[560px]"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              focusWhatIsLeft()
            }}
          >
            <DialogHeader className="text-left">
              <DialogTitle>{TITLE}</DialogTitle>
              <DialogDescription>{intro}</DialogDescription>
            </DialogHeader>
            {form}
          </DialogContent>
        </Dialog>
      </SuggestedAlertsBanner>
    )
  }

  // Always the same structure, so that the content keeps its state when the offer comes or goes.
  return (
    <>
      {offer}
      {children?.(isUndecided)}
    </>
  )
}

function SuggestedAlertsBanner({
  chooseRef,
  isLate,
  discovering,
  className,
  onOpen,
  onNotNow,
  children,
}: {
  chooseRef: React.Ref<HTMLButtonElement>
  isLate: boolean
  discovering: boolean
  className?: string
  onOpen: () => void
  onNotNow: () => void
  children: React.ReactNode
}) {
  const banner = (
    <section
      aria-label={TITLE}
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border bg-card px-4 py-2.5',
        className
      )}
    >
      <p className="flex min-w-0 flex-1 basis-72 items-start gap-2 text-[13px] leading-5">
        <BellRing className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <span>
          <span className="font-medium">Nothing watches these queues yet.</span>{' '}
          <span className="text-muted-foreground">
            Get a message when jobs fail, workers are gone or a backlog builds up.
          </span>
        </span>
      </p>
      <div className="flex items-center gap-2">
        <Button type="button" variant="ghost" size="xs" className={TOUCH_HEIGHT} onClick={onNotNow}>
          Not now
        </Button>
        <Button
          ref={chooseRef}
          type="button"
          size="xs"
          // Not `disabled`: that would drop the keyboard focus whenever discovery runs again.
          aria-disabled={discovering}
          title={discovering ? WAITS_FOR_DISCOVERY : undefined}
          className={cn('aria-disabled:opacity-50', TOUCH_HEIGHT)}
          onClick={() => {
            // The title above does not show on touch screens.
            if (discovering) toast.info(WAITS_FOR_DISCOVERY)
            else onOpen()
          }}
        >
          Choose alerts
        </Button>
      </div>
      {children}
    </section>
  )
  if (!isLate) return banner
  // Below the table and without a height of its own: a table that fills the page keeps its size,
  // and the page scrolls to the offer. The margin takes back the gap of the page's column.
  return (
    <div className="order-last -mt-4 h-0 shrink-0">
      <div className="py-4">{banner}</div>
    </div>
  )
}

/**
 * `preselect` only for types that wake nobody up: one click sends every suggested alert there.
 * A webhook can lead to anything, on-call tools included. A type that is missing here, for
 * example from a newer server, is offered but never preselected.
 */
const DESTINATION_TYPES: Record<AlertDestinationType, { label: string; preselect: boolean }> = {
  email: { label: 'Email', preselect: true },
  slack: { label: 'Slack', preselect: true },
  linear: { label: 'Linear', preselect: true },
  webhook: { label: 'Webhook', preselect: false },
  pagerduty: { label: 'PagerDuty', preselect: false },
}

const destinationType = (type: string) =>
  Object.hasOwn(DESTINATION_TYPES, type)
    ? DESTINATION_TYPES[type as AlertDestinationType]
    : { label: type, preselect: false }

interface Recipient {
  value: string
  label: string
  /** Coarse kind for analytics; never the address. */
  kind: string
  preselect: boolean
  routes: NotificationRouteDraft[]
}

const NOBODY: Recipient = {
  value: 'none',
  label: 'Nobody, only show them in Durabull',
  kind: 'none',
  preselect: true,
  routes: [],
}

/** Who can be told: what other rules use most, then the user's own email, then nobody. */
function useRecipients(): {
  recipients: Recipient[]
  canAddDestinations: boolean
  isLoading: boolean
} {
  const { config, isLoading: configLoading } = useAppConfig()
  const canEmail = config.email?.enabled === true
  const { user } = useAuth()
  const { can, isPaused } = useEntitlement()
  const destinationsQuery = useAlertDestinations()

  const saved = (destinationsQuery.data?.destinations ?? [])
    .filter((destination) => {
      const feature = featureForDeliveryType(destination.type)
      return (
        destination.enabled &&
        !isPaused('alert_destination', destination.id) &&
        (feature === null || can(feature)) &&
        (destination.type !== 'email' || canEmail)
      )
    })
    .sort((a, b) => b.inUseByRuleCount - a.inUseByRuleCount)
    .map((destination) => {
      const { label, preselect } = destinationType(destination.serverType ?? destination.type)
      return {
        value: destination.id,
        label: `${destination.name} (${label})`,
        kind: destination.type,
        preselect,
        routes: [createDestinationNotificationRouteDraft(1, destination.id)],
      }
    })

  // The local user of an install without accounts has no real address.
  const ownEmail = canEmail && !config.authless ? user?.email : undefined
  const own = ownEmail
    ? [
        {
          value: 'me',
          label: `Email to ${ownEmail}`,
          kind: 'own_email',
          preselect: true,
          routes: [createNotificationRouteDraft(1, ownEmail)],
        },
      ]
    : []

  return {
    recipients: [...saved, ...own, NOBODY],
    canAddDestinations: destinationsQuery.data?.canManage !== false,
    isLoading: configLoading || destinationsQuery.isLoading,
  }
}

type Outcome =
  /** `recipient` is null for a rule that already existed: it may notify someone else. */
  | { status: 'on'; recipient: Recipient | null }
  | { status: 'existing'; message: string }
  /** `isRefused`: the plan has no room for it. */
  | { status: 'failed'; message: string; isRefused?: boolean }

type CreatedRule = Awaited<ReturnType<ReturnType<typeof useCreateAlertRule>['mutateAsync']>>

function outcomeOf({ rule, created, suspended }: CreatedRule, recipient: Recipient): Outcome {
  if (created) return { status: 'on', recipient }
  const stopped = suspended
    ? 'paused by your plan'
    : rule.state === 'disabled'
      ? 'muted'
      : rule.state === 'snoozed'
        ? 'snoozed'
        : null
  return stopped
    ? { status: 'existing', message: `already existed and is ${stopped}` }
    : { status: 'on', recipient: null }
}

/** Says only what is certain about rules that someone else, or an earlier try, created. */
function describeResult(suggestions: SuggestedAlert[], outcomes: ReadonlyMap<string, Outcome>) {
  const results = suggestions.flatMap((suggestion) => {
    const outcome = outcomes.get(suggestion.key)
    return outcome ? [{ name: suggestion.draft.name, outcome }] : []
  })
  const stopped = results.flatMap(({ name, outcome }) =>
    outcome.status === 'existing' ? [`${name} ${outcome.message}.`] : []
  )
  const recipients = results.flatMap(({ outcome }) =>
    outcome.status === 'on' ? [outcome.recipient] : []
  )
  const [first] = recipients
  const messages: string[] = [...stopped]
  if (stopped.length > 0 || recipients.includes(null)) {
    if (stopped.length === 0) messages.push('Some rules already existed.')
    messages.push('Check them on the Rules page.')
  } else if (recipients.some((recipient) => recipient?.value !== first?.value)) {
    messages.push('The messages do not all go to the same place. Check them on the Rules page.')
  } else if (first) {
    messages.push(
      first.routes.length === 0
        ? 'Incidents appear on the Alerts page.'
        : `Messages go to: ${first.label}.`
    )
  }
  return { on: recipients.length, description: messages.join(' ') }
}

function WhatWasNotChecked({ facts }: { facts: SuggestedAlertFacts }) {
  return (
    <>
      {facts.problem ? (
        <p className="text-[13px] leading-5">
          Not everything could be checked. {facts.problem} Rules that need it are listed as “Cannot
          be checked”.
        </p>
      ) : null}
      {facts.hasSchedules === null ? (
        <p className="text-xs leading-5 text-muted-foreground">
          Whether this connection has scheduled jobs could not be checked. If it has, add a rule for
          missed schedules on the Rules page.
        </p>
      ) : null}
    </>
  )
}

function SuggestedAlertsForm({
  orgSlug,
  connectionId,
  placement,
  onRunningChange,
  onNotNow,
  onFinished,
}: {
  orgSlug: string
  connectionId: string
  placement: SuggestedAlertsProps['placement']
  onRunningChange: (running: boolean) => void
  onNotNow: () => void
  onFinished: () => void
}) {
  const factsQuery = useSuggestedAlertFacts(connectionId)
  const { recipients, canAddDestinations, isLoading: recipientsLoading } = useRecipients()
  const entitlement = useEntitlement()
  const createRule = useCreateAlertRule(connectionId)
  const formId = useId()

  const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null)
  const [recipientValue, setRecipientValue] = useState<string | null>(null)
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map())
  const [isRunning, setIsRunning] = useState(false)
  // State is too slow for a double click: both clicks see the render from before the first.
  const runningRef = useRef(false)

  if (factsQuery.isLoading || recipientsLoading || entitlement.isLoading) {
    return (
      <output className="block space-y-3" aria-label="Loading suggested alerts">
        {[1, 2, 3].map((row) => (
          <Skeleton key={row} className="h-12 w-full" />
        ))}
      </output>
    )
  }

  const facts: SuggestedAlertFacts = factsQuery.data ?? {
    hasSchedules: null,
    mostWaiting: null,
    mostFailuresLastHour: null,
    mostFailuresTenMinutes: null,
    failuresEstimated: false,
    failuresUnclear: false,
    problem: null,
  }
  const suggestions = buildSuggestedAlerts(facts)
  const isDone = (key: string) => {
    const status = outcomes.get(key)?.status
    return status === 'on' || status === 'existing'
  }
  const open = suggestions.filter(
    (suggestion) => !isDone(suggestion.key) && suggestion.unavailable === undefined
  )
  const { remaining, used } = entitlement.capacity('alerts.enabled')
  // A rule whose answer got lost may exist and need no room, so it can be tried again on a full plan.
  const unanswered = open.filter(({ key }) => {
    const outcome = outcomes.get(key)
    return outcome?.status === 'failed' && !outcome.isRefused
  }).length
  const room = remaining === null ? open.length : Math.max(remaining, unanswered)
  const selected = open
    .filter((suggestion) =>
      chosen === null ? !suggestion.isUncertain : chosen.has(suggestion.key)
    )
    .slice(0, room)
  const isSelected = (key: string) => selected.some((suggestion) => suggestion.key === key)
  const recipient =
    recipients.find((candidate) => candidate.value === recipientValue) ??
    recipients.find((candidate) => candidate.preselect) ??
    NOBODY
  const countOf = (status: Outcome['status']) =>
    [...outcomes.values()].filter((outcome) => outcome.status === status).length
  const onCount = countOf('on')
  const failedCount = countOf('failed')
  const hasStarted = onCount + countOf('existing') > 0

  const toggle = (key: string) => {
    const next = new Set(selected.map((suggestion) => suggestion.key as string))
    if (!next.delete(key)) next.add(key)
    setChosen(next)
  }

  async function turnOn(batch: SuggestedAlert[]) {
    if (runningRef.current || batch.length === 0) return
    runningRef.current = true
    setIsRunning(true)
    onRunningChange(true)
    // Only this batch is tried again if some of it fails.
    setChosen(new Set(batch.map((suggestion) => suggestion.key)))

    const results = new Map([...outcomes].filter(([, outcome]) => outcome.status !== 'failed'))
    let created = 0
    let planDenied: string | null = null
    for (const suggestion of batch) {
      if (planDenied !== null) {
        results.set(suggestion.key, { status: 'failed', message: planDenied, isRefused: true })
        continue
      }
      try {
        const result = await createRule.mutateAsync({
          ...serializeAlertRuleDraft({
            ...suggestion.draft,
            notificationRoutes: recipient.routes,
          }),
          onlyIfMissing: true,
        })
        if (result.created) created += 1
        results.set(suggestion.key, outcomeOf(result, recipient))
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Something went wrong.'
        const isRefused = isPlanDenial(error)
        results.set(suggestion.key, { status: 'failed', message, isRefused })
        // The rest would be refused for the same reason.
        if (isRefused) planDenied = message
      }
      setOutcomes(new Map(results))
    }

    setOutcomes(new Map(results))
    runningRef.current = false
    setIsRunning(false)
    onRunningChange(false)
    const succeeded = [...results.values()].every((outcome) => outcome.status !== 'failed')
    trackEvent(AnalyticsEvents.SUGGESTED_ALERTS_ENABLED, {
      page: placement,
      success: succeeded,
      alert_rule_count: created,
      alert_channel: recipient.kind,
    })
    if (!succeeded) return

    const { on, description } = describeResult(suggestions, results)
    if (on === 0) toast.warning('No alert was turned on', { description })
    else toast.success(on === 1 ? '1 alert is on' : `${on} alerts are on`, { description })
    onFinished()
  }

  return (
    <form
      className="flex min-h-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        void turnOn(selected)
      }}
    >
      <div
        className={cn(
          'space-y-4',
          // The margin keeps focus rings from being cut off.
          placement === 'queues' && '-mx-1 min-h-24 overflow-y-auto px-1'
        )}
      >
        {room === 0 && open.length > 0 ? (
          <LimitReachedNote limit="alerts.enabled" />
        ) : room < open.length ? (
          <p className="rounded-lg border bg-muted/40 px-3 py-2 text-[13px] leading-5 text-muted-foreground">
            <span className="font-medium text-foreground">
              Your plan has room for {room} more alert {room === 1 ? 'rule' : 'rules'}.
            </span>{' '}
            Clear one to pick another.{' '}
            <UpgradeNextStep plan={requiredPlanForLimit('alerts.enabled', used + open.length)} />
          </p>
        ) : null}

        <fieldset className="divide-y rounded-lg border" disabled={isRunning}>
          <legend className="sr-only">Alerts to turn on</legend>
          {suggestions.map((suggestion) => {
            const outcome = outcomes.get(suggestion.key)
            const inputId = `${formId}-${suggestion.key}`
            const on = outcome?.status === 'on'
            return (
              <div key={suggestion.key} className="relative flex items-start gap-3 px-3 py-2.5">
                {outcome?.status === 'existing' ? (
                  <BellOff
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                ) : on ? (
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-success" aria-hidden />
                ) : (
                  <input
                    id={inputId}
                    type="checkbox"
                    className="mt-[3px] h-3.5 w-3.5 shrink-0 accent-foreground"
                    checked={isSelected(suggestion.key)}
                    disabled={
                      suggestion.unavailable !== undefined ||
                      (!isSelected(suggestion.key) && selected.length >= room)
                    }
                    onChange={() => toggle(suggestion.key)}
                    aria-describedby={`${inputId}-about`}
                  />
                )}
                <div className="min-w-0 text-[13px] leading-5">
                  {outcome && outcome.status !== 'failed' ? (
                    <p className="font-medium">
                      {suggestion.draft.name}{' '}
                      {outcome.status === 'on' ? (
                        <span className="font-normal text-status-success">is on</span>
                      ) : (
                        <span className="font-normal text-muted-foreground">{outcome.message}</span>
                      )}
                    </p>
                  ) : (
                    // Covers the row, which is easier to hit; the name stays short for screen readers.
                    <label
                      htmlFor={inputId}
                      className="block font-medium after:absolute after:inset-0 after:cursor-pointer"
                    >
                      {suggestion.draft.name}
                    </label>
                  )}
                  <div id={`${inputId}-about`}>
                    {suggestion.unavailable ? (
                      <p className="text-muted-foreground">{suggestion.unavailable}</p>
                    ) : (
                      <>
                        <p>{suggestion.condition}</p>
                        <p className="text-xs leading-5 text-muted-foreground">
                          {suggestion.reason}
                        </p>
                      </>
                    )}
                    {outcome?.status === 'failed' ? (
                      <p className="break-words text-status-danger">
                        Not turned on: {outcome.message}
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>
            )
          })}
        </fieldset>
        <WhatWasNotChecked facts={facts} />
      </div>

      <div className="space-y-1.5" hidden={room === 0}>
        {recipients.length > 1 ? (
          <>
            <Label htmlFor={`${formId}-to`} className="text-[13px]">
              Send messages to
            </Label>
            <Select
              id={`${formId}-to`}
              className={TOUCH_HEIGHT}
              value={recipient.value}
              disabled={isRunning}
              onChange={(event) => setRecipientValue(event.target.value)}
            >
              {recipients.map((candidate) => (
                <option key={candidate.value} value={candidate.value}>
                  {candidate.label}
                </option>
              ))}
            </Select>
          </>
        ) : null}
        {recipient === NOBODY ? (
          <p className="flex items-start gap-2 text-[13px] leading-5">
            <BellOff className="mt-0.5 h-4 w-4 shrink-0 text-status-warning" aria-hidden />
            <span>
              Incidents will only appear on the Alerts page.{' '}
              {recipients.length > 1 ? (
                'Choose above who gets messages.'
              ) : canAddDestinations ? (
                <>
                  <Link
                    to="/$orgSlug/c/$connectionId/alerts/destinations"
                    params={{ orgSlug, connectionId }}
                    className="font-medium underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
                  >
                    Set up a destination
                  </Link>{' '}
                  first to get messages.
                </>
              ) : (
                'Ask an organization owner or admin to set up a destination to get messages.'
              )}
            </span>
          </p>
        ) : (
          <p className="text-xs leading-5 text-muted-foreground">
            After an alert for a queue, the same alert stays quiet for that queue for{' '}
            {suggestions[0].draft.cooldownMinutes} minutes.
          </p>
        )}
      </div>

      <output className="block text-[13px] leading-5 empty:sr-only">
        {!isRunning && failedCount > 0
          ? `${onCount} of ${onCount + failedCount} alerts are on.${room > 0 ? ' You can try the rest again.' : ''}`
          : null}
      </output>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          className={TOUCH_HEIGHT}
          disabled={isRunning}
          onClick={hasStarted ? onFinished : onNotNow}
        >
          {hasStarted ? 'Close' : 'Not now'}
        </Button>
        {room > 0 ? (
          <Button
            type="submit"
            className={TOUCH_HEIGHT}
            disabled={isRunning || selected.length === 0}
          >
            {isRunning ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
            {isRunning
              ? 'Turning on…'
              : failedCount > 0
                ? 'Try again'
                : `Turn on ${selected.length} ${selected.length === 1 ? 'alert' : 'alerts'}`}
          </Button>
        ) : null}
      </div>
    </form>
  )
}
