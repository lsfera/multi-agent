/** Less than the 10 s a test's clean-up may take, also when it stops two things in turn. */
const PATIENCE = 4000

/**
 * Stops what a test started, without waiting for a machine that is slow to remove a container: the test is over, and
 * Testcontainers' reaper removes whatever is left when the process ends. A failure within that time is the caller's.
 */
export const soon = async (stop: () => Promise<unknown>) => {
  const stopping = stop()
  // Past that time nobody waits for it, so its failure is nobody's.
  stopping.catch(() => undefined)
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([stopping, new Promise((resolve) => (timer = setTimeout(resolve, PATIENCE)))])
  } finally {
    clearTimeout(timer)
  }
}
