import type { CSSProperties, ImgHTMLAttributes } from 'react'

export type MarketingImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  alt: string
  src: string | { src: string; width?: number; height?: number }
  fill?: boolean
  priority?: boolean
  unoptimized?: boolean
  quality?: number
}

export function MarketingImage({
  src,
  alt,
  fill,
  priority,
  unoptimized: _unoptimized,
  quality: _quality,
  style,
  ...props
}: MarketingImageProps) {
  const image = typeof src === 'string' ? { src } : src
  const position: CSSProperties = fill
    ? { position: 'absolute', height: '100%', width: '100%', inset: 0 }
    : {}
  return (
    <img
      {...image}
      {...props}
      alt={alt}
      style={{ ...position, ...style }}
      loading={priority ? 'eager' : (props.loading ?? 'lazy')}
      fetchPriority={priority ? 'high' : props.fetchPriority}
    />
  )
}
