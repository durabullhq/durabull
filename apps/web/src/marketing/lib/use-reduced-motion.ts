import { useReducedMotion as useMotionPreference } from 'framer-motion'
import { useSyncExternalStore } from 'react'

const subscribe = () => () => {}
const clientSnapshot = () => true
const serverSnapshot = () => false

/** Keep the first browser render identical to SSR, then apply the user's preference. */
export function useReducedMotion() {
  const preference = useMotionPreference()
  const hydrated = useSyncExternalStore(subscribe, clientSnapshot, serverSnapshot)
  return hydrated ? preference : null
}
