import { dlopen, FFIType } from 'bun:ffi'

const PR_SET_DUMPABLE = 4

let hidden = false

/**
 * On Linux a process can read the environment and the memory of another one of the same user, and
 * the environment of this one holds every secret of Durabull. The KV store runs as the same user,
 * because the container has no other. After this the kernel refuses, also if the store is taken over.
 */
export function hideMemoryFromOtherProcesses(): void {
  if (hidden || process.platform !== 'linux') return
  const libc = dlopen('libc.so.6', {
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  })
  if (libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0) {
    throw new Error('Could not protect the memory of this process')
  }
  hidden = true
}
