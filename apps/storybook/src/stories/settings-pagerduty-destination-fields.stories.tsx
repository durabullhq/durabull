import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { PagerDutyDestinationFields } from '@/components/settings/pagerduty-destination-fields'
import type { PagerDutyRegion } from '@/hooks/use-alerts'

function PagerDutyDestinationFieldsPreview({
  savedKeyLast4,
  width = 'max-w-lg',
}: {
  savedKeyLast4?: string
  width?: string
}) {
  const [routingKey, setRoutingKey] = useState('')
  const [region, setRegion] = useState<PagerDutyRegion>('us')
  return (
    <div className={`${width} space-y-4`}>
      <PagerDutyDestinationFields
        routingKey={routingKey}
        onRoutingKeyChange={setRoutingKey}
        region={region}
        onRegionChange={setRegion}
        savedKeyLast4={savedKeyLast4}
      />
    </div>
  )
}

const meta = {
  title: 'Web Components/Settings/PagerDuty Destination Fields',
  component: PagerDutyDestinationFieldsPreview,
} satisfies Meta<typeof PagerDutyDestinationFieldsPreview>
export default meta
type Story = StoryObj<typeof meta>
export const NewDestination: Story = {}
export const Editing: Story = { args: { savedKeyLast4: '9f3c' } }
export const PhoneWidth: Story = { args: { width: 'max-w-[320px]' } }
