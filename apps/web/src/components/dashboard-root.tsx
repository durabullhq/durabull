import { configureDurabullTelemetry, toDemoEvent } from '@durabull/analytics/browser'
import { ReactQueryDevtools } from '@tanstack/react-query-devtools'
import { TanStackRouterDevtools } from '@tanstack/react-router-devtools'
import { PostHogProvider } from 'posthog-js/react'
import { useEffect, useMemo } from 'react'
import { AppUpdateBanner } from '@/components/app-update-banner'
import { ConnectionProvider } from '@/components/connection-provider'
import { DashboardLayout } from '@/components/dashboard-layout'
import { ThemeProvider } from '@/components/theme-provider'
import { Toaster } from '@/components/ui/sonner'
import { useAppConfig } from '@/hooks/use-app-config'
import { useIsElectronShell } from '@/hooks/use-electron-shell'
import { APP_BUILD_INFO } from '@/lib/app-version'

const USE_DEVTOOLS = false

export function DashboardRoot() {
  const { config, isLoading } = useAppConfig()
  const isElectronShell = useIsElectronShell()
  const telemetryRuntimeContext = useMemo(
    () => ({
      authless: config.authless,
      env_connections: config.envConnections,
      environment: config.environment,
      persistence: config.persistence,
      runtime: isElectronShell ? 'electron' : 'web',
      stateless: config.stateless,
      app_version: APP_BUILD_INFO.version,
      app_build_id: APP_BUILD_INFO.buildId,
      api_version: config.version.version,
      api_build_id: config.version.buildId,
      release_channel: config.version.releaseChannel,
      deployment: config.telemetry.deployment,
      distribution: config.telemetry.distribution,
      surface: 'app',
    }),
    [
      config.authless,
      config.envConnections,
      config.environment,
      config.persistence,
      config.stateless,
      config.version.version,
      config.version.buildId,
      config.version.releaseChannel,
      config.telemetry.deployment,
      config.telemetry.distribution,
      isElectronShell,
    ]
  )

  useEffect(() => {
    configureDurabullTelemetry({
      enabled: config.telemetry.enabled,
      collectionRequired: config.telemetry.collectionRequired,
      dedupeIdentifiedPosthogEvents: config.telemetry.dedupeIdentifiedPosthogEvents,
      disclosureUrl: config.telemetry.disclosureUrl,
      runtimeContext: telemetryRuntimeContext,
    })
  }, [
    config.telemetry.enabled,
    config.telemetry.collectionRequired,
    config.telemetry.dedupeIdentifiedPosthogEvents,
    config.telemetry.disclosureUrl,
    telemetryRuntimeContext,
  ])

  const content = (
    <ThemeProvider defaultTheme="dark" storageKey="durabull-theme">
      <ConnectionProvider>
        <DashboardLayout />
      </ConnectionProvider>
      <AppUpdateBanner />
      <Toaster />
      {USE_DEVTOOLS && <TanStackRouterDevtools position="bottom-right" />}
      {USE_DEVTOOLS && <ReactQueryDevtools buttonPosition="bottom-left" />}
    </ThemeProvider>
  )

  if (isLoading || !config.posthog.enabled || !config.posthog.key) {
    return content
  }

  return (
    <PostHogProvider
      apiKey={config.posthog.key}
      options={{
        api_host: config.posthog.host,
        ui_host: config.posthog.uiHost,
        defaults: '2025-05-24',
        capture_exceptions: true,
        persistence: 'localStorage+cookie',
        cross_subdomain_cookie: true,
        debug: config.environment === 'development',
        // Clicks and recordings would contain what a visitor typed. `toDemoEvent` drops them as well.
        ...(config.demo
          ? { before_send: toDemoEvent, autocapture: false, disable_session_recording: true }
          : {}),
        loaded: (posthog) => {
          try {
            posthog.register(telemetryRuntimeContext)
          } catch {
            // PostHog setup must never block application startup.
          }
        },
      }}
    >
      {content}
    </PostHogProvider>
  )
}
