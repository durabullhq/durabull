import { useAppConfig } from './use-app-config'

export function useAppMode() {
  const { config, isLoading } = useAppConfig()

  return {
    isAuthless: config.authless,
    envConnections: config.envConnections,
    persistence: config.persistence,
    stateless: config.stateless,
    environment: config.environment,
    hasDurablePersistence: config.persistence === 'postgres',
    /** Durabull Cloud subscriptions are active on this deployment. */
    billingEnabled: config.billing?.enabled === true,
    /** This server sends the weekly summary. */
    weeklyEmailEnabled: config.weeklyEmail?.enabled === true,
    /** Redis in a private network can be connected through the connector. */
    connectors: config.connectors === true,
    /** The answer above can change with the active organization. */
    connectorsByOrganization: config.connectorsByOrganization === true,
    /** This is an account a visitor borrowed; nothing leaves it. */
    isLiveDemo: config.demo !== undefined,
    isLoading,
  }
}
