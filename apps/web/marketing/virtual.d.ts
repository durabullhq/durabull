declare module 'virtual:durabull-marketing' {
  import type { ComponentType, ReactNode } from 'react'
  import type { MarketingMetadata } from './metadata'
  export const pages: Record<string, { component: ComponentType; metadata: MarketingMetadata }>
  export const PostHogProvider: ComponentType<{ children: ReactNode }>
  export const MarketingGoogleAnalytics: ComponentType
  export function getMarketingMetadata(path: string): Promise<MarketingMetadata | undefined>
  export const MarketingPage: ComponentType<{ path: string }>
}
