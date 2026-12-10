/** Wait this long after the text changes before offering Post again. */
export const POST_STABLE_MS = 1500;

/** One debounce for mount. A settled message does not also wait out the stability gate. */
export const MOUNT_DEBOUNCE_MS = 200;

export interface PillTrack {
  text: string;
  changedAt: number;
  /** True only after the text has changed since the first time we saw the element. */
  changing: boolean;
}

/** First sight is settled. A later edit starts the stability wait. */
export function nextPillTrack(prior: PillTrack | undefined, text: string, now: number): PillTrack {
  if (!prior) return { text, changedAt: now, changing: false };
  if (prior.text !== text) return { text, changedAt: now, changing: true };
  if (prior.changing && now - prior.changedAt >= POST_STABLE_MS) return { text, changedAt: prior.changedAt, changing: false };
  return prior;
}

/** A streaming indicator hides the pill. A settled message is ready immediately. */
export function postPillReady(track: PillTrack, now: number, streaming: boolean): boolean {
  void now;
  if (streaming) return false;
  return !track.changing;
}

/** How soon a settled thread can show its pills: the mount debounce alone. */
export function settledThreadPillMs(): number {
  return MOUNT_DEBOUNCE_MS;
}
