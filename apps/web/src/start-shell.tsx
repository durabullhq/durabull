import { HeadContent, Scripts, useMatches } from '@tanstack/react-router'
import type { ReactNode } from 'react'

export function StartShell({ children }: { children: ReactNode }) {
  const marketing = useMatches({
    select: (matches) => matches.some((match) => match.routeId.startsWith('/~marketing')),
  })
  return (
    <html
      lang="en"
      className={marketing ? 'dark' : undefined}
      data-surface={marketing ? 'marketing' : 'dashboard'}
      suppressHydrationWarning
    >
      <head>
        <HeadContent />
        {!marketing && (
          <script>{`try{if(/\\belectron\\b/i.test(navigator.userAgent))document.documentElement.classList.add('electron-shell');const t=localStorage.getItem('durabull-theme')||'dark';document.documentElement.classList.add(t==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):t)}catch(e){}`}</script>
        )}
      </head>
      <body className="min-h-screen bg-background font-sans antialiased">
        <div id="root">{children}</div>
        <Scripts />
      </body>
    </html>
  )
}
