/** The few facts the Worker and the container have to agree on. */

/** Port the container listens on. */
export const CONTAINER_PORT = 3000

/** Answers as soon as the API accepts traffic. Never forwarded from the public internet. */
export const READY_PATH = '/__container/ready'
