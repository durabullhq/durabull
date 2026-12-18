import type { AnchorHTMLAttributes, ReactNode } from 'react'

export type MarketingLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  href: string
  children?: ReactNode
}

/**
 * Normalize internal marketing links to match trailing-slash canonical URLs
 * while leaving external URLs, hash links, and static file extensions untouched.
 */
export function normalizeMarketingHref(href: string): string {
  const path = href.split(/[?#]/, 1)[0] ?? ''
  if (
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !path.endsWith('/') &&
    !path.split('/').at(-1)?.includes('.')
  ) {
    return `${path}/${href.slice(path.length)}`
  }
  return href
}

export function MarketingLink({ href, children, ...props }: MarketingLinkProps) {
  return (
    <a {...props} href={normalizeMarketingHref(href)}>
      {children}
    </a>
  )
}
