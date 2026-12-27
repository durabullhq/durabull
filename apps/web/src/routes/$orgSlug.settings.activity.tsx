import { createFileRoute } from '@tanstack/react-router'
import { ActivityPage } from '@/components/settings/activity-page'
import { LocalInstallNotice, useSettingsTopBar } from '@/components/settings/settings-layout'
import { useAppMode } from '@/hooks/use-app-mode'

export const Route = createFileRoute('/$orgSlug/settings/activity')({
  component: ActivitySettingsRoute,
})

function ActivitySettingsRoute() {
  const { isAuthless } = useAppMode()

  useSettingsTopBar('Activity')

  // With one local user there is nobody to tell apart, so nothing is recorded.
  if (isAuthless) return <LocalInstallNotice />
  return <ActivityPage />
}
