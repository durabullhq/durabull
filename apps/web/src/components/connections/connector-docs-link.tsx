import { ExternalLink } from 'lucide-react'

const DOCS_URL = 'https://durabull.io/documentation/getting-started/private-redis-connector'

export function ConnectorDocsLink() {
  return (
    <a
      href={DOCS_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 font-medium text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
    >
      How the connector works
      <ExternalLink className="h-3 w-3" aria-hidden />
    </a>
  )
}
