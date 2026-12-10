/** Wait this long after the last text change before offering Post. */
export const POST_STABLE_MS = 1500;

/** A streaming indicator hides the pill. Otherwise the text must have sat still. */
export function postPillReady(input: { changedAt: number; now: number; streaming: boolean }): boolean {
  if (input.streaming) return false;
  return input.now - input.changedAt >= POST_STABLE_MS;
}
