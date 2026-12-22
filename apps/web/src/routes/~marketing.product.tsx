import { createFileRoute } from '@tanstack/react-router'
import { marketingHead } from '@/marketing/lib/metadata'
import ProductPage, { metadata } from '@/marketing/pages/product'

export const Route = createFileRoute('/~marketing/product')({
  ssr: true,
  head: () => marketingHead(metadata),
  component: ProductPage,
})
