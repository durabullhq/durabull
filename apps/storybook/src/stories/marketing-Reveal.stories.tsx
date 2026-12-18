import { Reveal } from '@/marketing/components/v2/reveal'
import type { Meta, StoryObj } from '@storybook/react-vite'
import '@/marketing/styles/v2.css'
const meta = {
  title: 'Marketing/V2 / Reveal/Reveal',
  component: Reveal,
  args: { children: <p className="p-12 text-xl">Queue operations, clearly presented.</p> },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Reveal>
export default meta
export const Default: StoryObj<typeof meta> = {}
