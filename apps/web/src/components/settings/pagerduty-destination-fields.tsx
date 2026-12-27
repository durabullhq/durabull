import { SecretInput } from '@/components/secret-input'
import { Label } from '@/components/ui/label'
import { Select } from '@/components/ui/select'
import type { PagerDutyRegion } from '@/hooks/use-alerts'

/** Integration key and service region of a PagerDuty destination. */
export function PagerDutyDestinationFields({
  routingKey,
  onRoutingKeyChange,
  region,
  onRegionChange,
  savedKeyLast4,
  idPrefix = 'pagerduty-destination',
}: {
  routingKey: string
  onRoutingKeyChange: (value: string) => void
  region: PagerDutyRegion
  onRegionChange: (region: PagerDutyRegion) => void
  /** Set when editing: a blank key then keeps the stored one. */
  savedKeyLast4?: string
  idPrefix?: string
}) {
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-key`}>Integration key</Label>
        <SecretInput
          id={`${idPrefix}-key`}
          value={routingKey}
          onChange={(event) => onRoutingKeyChange(event.target.value)}
          placeholder={
            savedKeyLast4 === undefined
              ? '32-character integration key'
              : `Leave blank to keep existing (…${savedKeyLast4})`
          }
          autoComplete="off"
          aria-describedby={`${idPrefix}-key-hint`}
        />
        <p id={`${idPrefix}-key-hint`} className="text-sm text-muted-foreground">
          In PagerDuty, open Services → Service Directory → your service → Integrations, add{' '}
          <span className="font-medium text-foreground">Events API V2</span> and copy its
          integration key.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-region`}>Service region</Label>
        <Select
          id={`${idPrefix}-region`}
          value={region}
          onChange={(event) => onRegionChange(event.target.value === 'eu' ? 'eu' : 'us')}
          aria-describedby={`${idPrefix}-region-hint`}
        >
          <option value="us">US</option>
          <option value="eu">EU</option>
        </Select>
        <p id={`${idPrefix}-region-hint`} className="text-sm text-muted-foreground">
          Choose EU if your PagerDuty address ends in .eu.pagerduty.com.
        </p>
      </div>
    </>
  )
}
