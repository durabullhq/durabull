import { useLocation } from '@tanstack/react-router'
import { FrameworkProvider } from 'fumadocs-core/framework'
import { RootProvider as BaseProvider } from 'fumadocs-ui/provider/base'
import type { ComponentProps } from 'react'

const framework = {
  usePathname: () => useLocation().pathname.replace(/^\/~marketing/, '') || '/',
  useParams: () => ({}),
  useRouter: () => ({
    push: (url: string) => window.location.assign(url),
    refresh: () => window.location.reload(),
  }),
}
export function RootProvider(props: ComponentProps<typeof BaseProvider>) {
  return (
    <FrameworkProvider {...framework}>
      <BaseProvider {...props} />
    </FrameworkProvider>
  )
}
