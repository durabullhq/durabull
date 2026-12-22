/** The few facts the Worker and the container have to agree on. */

/** Port the container listens on. */
export const CONTAINER_PORT = 3000

/**
 * Answers with a `ContainerStatus` as soon as the API accepts traffic. Like every
 * `/__container/` path it is never forwarded from the public internet.
 */
export const READY_PATH = '/__container/ready'

/** POST: take over the background jobs. */
export const ACTIVATE_PATH = '/__container/activate'

/** Set to "true" when another container may still run the background jobs. */
export const HOLD_BACKGROUND_KEY = 'DURABULL_HOLD_BACKGROUND'

export interface ContainerStatus {
  /** Requests in progress, not counting this one. */
  pending: number
  /** True until the background jobs were handed to this container. */
  held: boolean
  /** The demo fills its Redis with data first. */
  demo: 'off' | 'starting' | 'ready'
}
