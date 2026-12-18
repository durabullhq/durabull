import { pages } from 'virtual:durabull-marketing'
import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '../../marketing/metadata'
export const Route = createFileRoute('/~marketing/')({
  ssr: true,
  head: () => marketingHead(pages['/'].metadata),
  component: () => {
    const Page = pages['/'].component
    return <Page />
  },
})
