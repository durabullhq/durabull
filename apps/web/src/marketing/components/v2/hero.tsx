'use client'

import { motion } from 'framer-motion'
import { ArrowRight, Bot, FlaskConical } from 'lucide-react'
import { DEMO_PATH } from '@/lib/demo'
import { MarketingLink as Link } from '@/marketing/components/link'
import { WEB_APP_URL } from '@/marketing/lib/config'
import { useReducedMotion } from '@/marketing/lib/use-reduced-motion'
import { FeatureStream } from './feature-stream'
import { HeroGridShimmer } from './hero-grid-shimmer'
import { useHeroFadeUp } from './reveal'

export function V2Hero() {
  const reduceMotion = useReducedMotion()
  const fadeUp = useHeroFadeUp()

  return (
    <section className="relative overflow-hidden bg-[var(--v2-bg)] pt-36 sm:pt-44">
      <div aria-hidden className="v2-blueprint v2-blueprint-fade absolute inset-0" />
      <HeroGridShimmer />

      <div className="relative mx-auto max-w-4xl px-5 text-center sm:px-8">
        <motion.div {...fadeUp(0)}>
          <Link
            href="/mcp"
            className="v2-chip group inline-flex items-center gap-2.5 rounded-full py-1 pl-1 pr-3.5 text-[13px] text-[var(--v2-muted)] transition-colors hover:text-[var(--v2-fg)]"
          >
            <span className="rounded-full bg-[var(--v2-accent)] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-white">
              New
            </span>
            Durabull MCP for Claude, ChatGPT &amp; Cursor
            <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
          </Link>
        </motion.div>

        <motion.h1
          {...fadeUp(0.1)}
          className="v2-h mt-8 text-balance text-[clamp(2.6rem,5.6vw,4.4rem)] leading-[1.04]"
        >
          Agentic operations
          <br />
          for <span className="text-[var(--v2-accent)]">BullMQ</span>
        </motion.h1>

        <motion.p
          {...fadeUp(0.2)}
          className="mx-auto mt-6 max-w-2xl text-pretty text-base leading-relaxed text-[var(--v2-muted)] sm:text-lg"
        >
          Monitor queues, debug failures, and manage schedulers from one dashboard. Or hand the
          pager to your AI agent: Claude, ChatGPT, and Cursor can triage and fix jobs through
          Durabull MCP.
        </motion.p>

        <motion.div
          {...fadeUp(0.3)}
          className="mt-9 flex flex-wrap items-center justify-center gap-3.5"
        >
          <Link
            href={`${WEB_APP_URL}/signup`}
            className="v2-btn-primary inline-flex items-center gap-2 rounded-lg px-6 py-3 text-[15px] font-semibold"
          >
            Start Free
            <ArrowRight className="size-4" />
          </Link>
          <Link
            href="/mcp"
            className="v2-btn-ghost inline-flex items-center gap-2 rounded-lg px-6 py-3 text-[15px] font-medium"
          >
            <Bot className="size-4" />
            Connect your agent
          </Link>
          <Link
            href={`${WEB_APP_URL}${DEMO_PATH}`}
            className="v2-btn-ghost inline-flex items-center gap-2 rounded-lg px-6 py-3 text-[15px] font-medium"
          >
            <FlaskConical className="size-4" />
            Try the demo
          </Link>
        </motion.div>

        <motion.p {...fadeUp(0.4)} className="v2-mono mt-7 text-[var(--v2-faint)]">
          Open source · Free to start · Cloud, desktop, or self-hosted
        </motion.p>
      </div>

      {/* vibrant band with top-cropped product screenshot */}
      <div className="v2-dark v2-shot-bg relative mt-16 sm:mt-20">
        <FeatureStream />
        <div className="relative mx-auto max-w-6xl px-5 pt-14 sm:px-8 sm:pt-20">
          <motion.div
            {...(reduceMotion
              ? {
                  initial: false as const,
                  animate: { opacity: 1, y: 0 },
                  transition: { duration: 0 },
                }
              : {
                  initial: { opacity: 0, y: 56 },
                  animate: { opacity: 1, y: 0 },
                  transition: { duration: 0.9, delay: 0.35, ease: [0.2, 0.8, 0.2, 1] as const },
                })}
          >
            {/* crop: show roughly the top third of the product */}
            <div className="v2-frame max-h-[290px] rounded-t-xl border-b-0 sm:max-h-[400px] lg:max-h-[480px]">
              <div className="flex items-center gap-1.5 border-b border-[var(--v2-line)] px-4 py-2.5">
                <span className="size-2.5 rounded-full bg-[#ff5f57]" />
                <span className="size-2.5 rounded-full bg-[#febc2e]" />
                <span className="size-2.5 rounded-full bg-[#28c840]" />
                <span className="v2-mono ml-3 normal-case tracking-normal text-[var(--v2-faint)]">
                  app.durabull.io — fleet analytics
                </span>
              </div>
              <video
                src="/videos/product-showcase.mp4"
                poster="/screenshots/fleet-analytics-dash.png"
                autoPlay={!reduceMotion}
                muted
                loop
                playsInline
                preload="metadata"
                aria-label="Durabull product walkthrough showing fleet-wide queue health, throughput, and operational telemetry."
                className="w-full"
              />
            </div>
          </motion.div>
        </div>
      </div>
    </section>
  )
}
