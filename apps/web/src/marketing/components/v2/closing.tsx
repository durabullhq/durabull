'use client'

import { ArrowRight, Github } from 'lucide-react'
import { MarketingLink as Link } from '@/marketing/components/link'
import { DurabullLogo, DurabullWordmark } from '@/marketing/components/durabull-logo'
import { GITHUB_RELEASE_URL, WEB_APP_URL } from '@/marketing/lib/config'
import { EmberField } from './ember-field'
import { Reveal } from './reveal'

export function V2FinalCta() {
  return (
    <section className="v2-dark relative overflow-hidden bg-[var(--v2-bg)] py-28">
      <div
        aria-hidden
        className="absolute inset-0"
        style={{
          background:
            'radial-gradient(55% 80% at 50% 100%, rgba(249,115,22,0.14) 0%, transparent 60%)',
        }}
      />
      <EmberField />
      <div className="relative mx-auto max-w-3xl px-5 text-center sm:px-8">
        <Reveal>
          <p className="v2-mono text-[var(--v2-accent)]">Your queues are running right now</p>
          <h2 className="v2-h mt-5 text-balance text-4xl leading-tight text-[var(--v2-fg)] sm:text-5xl">
            Know what they&apos;re doing — before 3 a.m. does.
          </h2>
          <p className="mx-auto mt-6 max-w-xl text-pretty text-[15px] leading-relaxed text-[var(--v2-muted)] sm:text-base">
            Connect Redis to inspect your queues, workers, and failed jobs, then connect your agent
            to keep an eye on them with you. The hosted app is free to start.
          </p>
        </Reveal>

        <Reveal delay={0.12}>
          <div className="mt-9 flex flex-wrap items-center justify-center gap-3.5">
            <Link
              href={`${WEB_APP_URL}/signup`}
              className="v2-btn-accent inline-flex items-center gap-2 rounded-lg px-7 py-3.5 text-[15px] font-semibold"
            >
              Start Free
              <ArrowRight className="size-4" />
            </Link>
            <Link
              href="https://github.com/durabullhq/durabull"
              className="v2-btn-ghost inline-flex items-center gap-2 rounded-lg px-7 py-3.5 text-[15px] font-medium"
            >
              <Github className="size-4" />
              Star on GitHub
            </Link>
          </div>
          <p className="v2-mono mt-7 text-[var(--v2-faint)]">
            cloud · macOS &amp; windows desktop · homebrew · docker self-host · any MCP agent
          </p>
        </Reveal>
      </div>
    </section>
  )
}

const footerLinks = [
  { label: 'Durabull MCP', href: '/mcp' },
  { label: 'Slack app', href: '/integrations/slack' },
  { label: 'Compare', href: '/compare' },
  { label: 'Guides', href: '/blog' },
  { label: 'Documentation', href: '/documentation' },
  { label: 'UI catalog', href: '/ui/' },
  { label: 'Desktop apps', href: GITHUB_RELEASE_URL },
  { label: 'GitHub', href: 'https://github.com/durabullhq/durabull' },
  { label: 'Pricing', href: '/pricing' },
  { label: 'Contact', href: '/contact' },
]

export function V2Footer() {
  return (
    <footer className="border-t border-[var(--v2-line)] bg-[var(--v2-bg)]">
      <div className="mx-auto max-w-7xl px-5 py-9 sm:px-8">
        <div className="flex flex-col items-start justify-between gap-6 lg:flex-row lg:items-center">
          <div className="flex items-center gap-2.5">
            <DurabullLogo className="h-6 w-6 text-[var(--v2-accent)]" />
            <DurabullWordmark className="h-[13px] text-[var(--v2-fg)]" />
            <span className="v2-mono ml-3 flex items-center gap-1.5 text-[var(--v2-ok)]">
              <span className="v2-pulse-dot inline-block size-1.5 rounded-full bg-[var(--v2-ok)]" />
              BullMQ operations
            </span>
          </div>

          <nav aria-label="Site links" className="flex flex-wrap items-center gap-x-5 gap-y-3">
            {footerLinks.map((link) => {
              // The UI catalog is a separate static site, outside the Next.js router.
              const FooterLink = link.href.startsWith('/') && link.href !== '/ui/' ? Link : 'a'

              return (
                <FooterLink
                  key={link.label}
                  href={link.href}
                  className="text-[12.5px] text-[var(--v2-muted)] transition-colors hover:text-[var(--v2-fg)]"
                >
                  {link.label}
                </FooterLink>
              )
            })}
          </nav>
        </div>
        <div className="mt-7 flex flex-wrap items-center justify-between gap-4 border-t border-[var(--v2-line)] pt-5">
          <p className="v2-mono text-[var(--v2-muted)]">
            © {new Date().getFullYear()} Durabull · Apache-2.0
          </p>
          <nav aria-label="Legal" className="flex gap-6 text-[12.5px] text-[var(--v2-muted)]">
            <Link href="/privacy" className="transition-colors hover:text-[var(--v2-fg)]">
              Privacy policy
            </Link>
            <Link href="/terms" className="transition-colors hover:text-[var(--v2-fg)]">
              Terms of service
            </Link>
          </nav>
        </div>
      </div>
    </footer>
  )
}
