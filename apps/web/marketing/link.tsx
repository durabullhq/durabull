import type { AnchorHTMLAttributes } from 'react'

type Props = AnchorHTMLAttributes<HTMLAnchorElement> & {
  href: string
  prefetch?: boolean
  replace?: boolean
  scroll?: boolean
}
// Ordinary anchors preserve URLs across the two hosts, including documentation hashes.
export default function Link({
  prefetch: _prefetch,
  replace: _replace,
  scroll: _scroll,
  ...props
}: Props) {
  // Match Next's trailingSlash export without changing external URLs or anchors.
  const path = props.href.split(/[?#]/, 1)[0]!
  const href =
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !path.endsWith('/') &&
    !path.split('/').at(-1)?.includes('.')
      ? `${path}/${props.href.slice(path.length)}`
      : props.href
  return <a {...props} href={href} />
}
