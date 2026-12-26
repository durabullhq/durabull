import { V2LogoMarquee } from '@/marketing/components/v2/logo-marquee'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/V2 / Logo Marquee/V2LogoMarquee',
  component: V2LogoMarquee,
  args: {},
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof V2LogoMarquee>
export default meta
export const Default: StoryObj<typeof meta> = {}
