import { createFileRoute, Outlet } from '@tanstack/react-router'
import { DemoSettingsNotice } from '@/components/demo-banner'
import { SettingsLayout } from '@/components/settings/settings-layout'
import { isDemo } from '@/lib/demo'

export const Route = createFileRoute('/$orgSlug/settings')({
  component: OrgSettingsLayout,
})

function OrgSettingsLayout() {
  const { orgSlug } = Route.useParams()

  if (isDemo()) return <DemoSettingsNotice />

  return (
    <SettingsLayout orgSlug={orgSlug}>
      <Outlet />
    </SettingsLayout>
  )
}
