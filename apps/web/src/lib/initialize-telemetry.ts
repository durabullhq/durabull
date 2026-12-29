import { configureDurabullTelemetry } from '@durabull/analytics/browser'
import { APP_BUILD_INFO } from './app-version'

export function initializeTelemetry() {
  const runtime = /\belectron\b/i.test(navigator.userAgent) ? 'electron' : 'web'
  configureDurabullTelemetry({
    enabled: false,
    collectionRequired: true,
    runtimeContext: {
      app_version: APP_BUILD_INFO.version,
      app_build_id: APP_BUILD_INFO.buildId,
      runtime,
    },
  })
}
