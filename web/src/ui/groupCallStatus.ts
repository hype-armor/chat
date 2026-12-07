import type { GroupCallStatus } from '../core/protocol'

/** Never replace a published result with an older poll. */
export function groupCallStatusPoller(
  poll: () => Promise<GroupCallStatus | undefined>,
  publish: (call: GroupCallStatus | undefined) => void,
) {
  let sequence = 0, published = 0, active = true
  return {
    async check() {
      if (!active) return
      const request = ++sequence
      let call: GroupCallStatus | undefined
      try { call = await poll() } catch { return }
      if (active && request > published) {
        published = request
        publish(call)
      }
    },
    stop() { active = false },
  }
}
