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

/**
 * A streaming indicator hides the pill. The last assistant waits until its text
 * has sat still for 1.5s, including from the first time it was seen.
 * Every older message is ready as soon as it is not mid-edit.
 */
export function postPillReady(track: PillTrack, now: number, streaming: boolean, lastAssistant = false): boolean {
  if (streaming) return false;
  if (lastAssistant) return now - track.changedAt >= POST_STABLE_MS;
  return !track.changing;
}

/** The source message changed after the preview opened, so the preview has to be built again. */
export function previewWentStale(previewed: string, current: string): boolean {
  return previewed !== current;
}

/** Leave Posting…. The rebuilt preview must not sit on a busy pill. */
export function clearPostingPill(pill: Element): void {
  pill.removeAttribute("disabled");
  pill.removeAttribute("aria-busy");
  pill.classList.remove("busy", "warn", "danger", "done");
}

export interface FlushedPost {
  messageKey?: string;
  status: "waiting" | "failed" | "expired" | "posted";
}

/** A flush is a status refresh. A 409 is failed, so the pill leaves Waiting. */
export function reconcileFlushedPosts<T extends FlushedPost>(
  posts: T[],
  flush: { sent?: { messageKey?: string }[]; expired?: { messageKey?: string }[]; failed?: { messageKey?: string } | null },
): T[] {
  const next = posts.map((post) => ({ ...post }));
  const mark = (key: string | undefined, status: T["status"]) => {
    if (!key) return;
    const found = next.find((post) => post.messageKey === key);
    if (found) found.status = status;
  };
  for (const item of flush.sent ?? []) mark(item.messageKey, "posted");
  for (const item of flush.expired ?? []) mark(item.messageKey, "expired");
  if (flush.failed) mark(flush.failed.messageKey, "failed");
  return next;
}

/** How soon a settled thread can show its pills: the mount debounce alone. */
export function settledThreadPillMs(): number {
  return MOUNT_DEBOUNCE_MS;
}
