import { createFileRoute } from '@tanstack/react-router'
import {
  LocalInstallNotice,
  SettingsPage,
  useSettingsTopBar,
} from '@/components/settings/settings-layout'
import { WeeklyEmailCard } from '@/components/settings/weekly-email-card'
import { useAppMode } from '@/hooks/use-app-mode'

export const Route = createFileRoute('/$orgSlug/settings/notifications')({
  component: NotificationSettingsPage,
})

function NotificationSettingsPage() {
  const { isAuthless } = useAppMode()

  useSettingsTopBar('Notifications')

  if (isAuthless) return <LocalInstallNotice />
  return (
    <SettingsPage title="Notifications" description="Emails that Durabull sends to you.">
      <WeeklyEmailCard />
    </SettingsPage>
  )
}
