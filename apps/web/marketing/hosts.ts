const prefix = '/~marketing'
export const isMarketingHost = (hostname: string) =>
  ['durabull.io', 'www.durabull.io', 'localhost'].includes(hostname)
export const marketingRewrite = {
  input: ({ url }: { url: URL }) => {
    if (
      isMarketingHost(url.hostname) &&
      !url.pathname.startsWith(prefix + '/') &&
      url.pathname !== prefix
    ) {
      const next = new URL(url)
      next.pathname = prefix + url.pathname
      return next
    }
  },
  output: ({ url }: { url: URL }) => {
    if (url.pathname === prefix || url.pathname.startsWith(prefix + '/')) {
      const next = new URL(url)
      next.pathname = url.pathname.slice(prefix.length) || '/'
      return next
    }
  },
}
