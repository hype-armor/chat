/**
 * Order overlapping link-menu actions so only the newest one reports feedback.
 * An earlier completion must not add feedback for a later attempt.
 */
export type LatestAttempt = {
  /** Start an attempt. Every earlier attempt becomes stale. */
  begin: () => number
  /** True while no newer attempt has started. */
  isLatest: (attempt: number) => boolean
}

export function createLatestAttempt(): LatestAttempt {
  let latest = 0
  return {
    begin: () => ++latest,
    isLatest: (attempt) => attempt === latest,
  }
}

/** One line of feedback: a success status or a refusal, never both. */
export type LinkActionOutcome = { status: string; error: string }

/**
 * Run one link-menu action and report only the newest attempt's outcome.
 * A cancelled Share reports nothing, and a stale attempt reports nothing.
 */
export async function runLatestAttempt(
  guard: LatestAttempt,
  action: () => Promise<LinkActionOutcome>,
  report: (outcome: LinkActionOutcome) => void,
): Promise<void> {
  const attempt = guard.begin()
  try {
    const outcome = await action()
    if (guard.isLatest(attempt)) report(outcome)
  } catch (error) {
    if (!guard.isLatest(attempt)) return
    if (error instanceof Error && error.name === 'AbortError') return
    report({ status: '', error: error instanceof Error ? error.message : 'The action failed' })
  }
}
