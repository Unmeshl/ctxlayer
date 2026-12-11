/** Queued-post sentences from spec v1.3 section 7. One place, so a design change swaps here. */

export const POST_COPY = {
  waitingPill: "◷ Waiting to post",
  cancelPost: "Cancel post",
  cancel: "Cancel",
  keepWaiting: "Keep waiting",
  canceledToast: "Canceled. Nothing was posted.",
  failedPill: "! Not posted",
  expiredPill: "! Not posted · expired",
  tokenRejected: "This token wasn’t accepted.",
  expiredBody: "This waited more than 24 hours, so it wasn’t sent.",
  close: "Close",
  postAgain: "Post again…",
  tryAgain: "Try again",
  review: "Review",
  waitingTitle: "Waiting to post",
} as const;

export function waitingToast(room: string): string {
  return `Not posted yet. Can’t reach ctxlayer. It will post to ${room} when the connection is back.`;
}

export function waitingBody(room: string, when: string): string {
  return `ctxlayer isn’t reachable. This will post to ${room} automatically, exactly as you previewed it. Queued ${when}.`;
}

export function postedToast(room: string): string {
  return `Posted to ${room}. It can’t be unposted from here.`;
}

/** Spec v1.5 §194. The time is the real posted time, in the same form as the example 12:07 PM. */
export function alreadyPostedBody(room: string, when: string): string {
  return `This text is already in ${room}, posted at ${when}. Post it again to add it as a new message.`;
}

/** Spec v1.5: Cancel lost the race. */
export function tooLateToCancel(room: string): string {
  return `Too late to cancel. It was already posted to ${room}.`;
}

/** Spec v1.5: a 409 save conflict. */
export function conflictBody(room: string): string {
  return `A different message with this id is already in ${room}, so this one wasn’t sent.`;
}

/** Spec v1.5 posting help. The same sentence in both switch positions. */
export const AUTO_SAVE_HELP = "You still see a short preview before anything is posted.";

/** A privacy or app link with no URL is not shown. */
export function linkShown(url: string): boolean {
  return url.trim().length > 0;
}

export function batchPostedToast(room: string, count: number): string {
  return `Posted to ${room}: ${count} that were waiting.`;
}

export function roomRejected(room: string): string {
  return `You can’t use ${room} with this token.`;
}

export function waitingPopupLine(count: number): string {
  return `${count} waiting to post · will send when ctxlayer is back`;
}

export function reviewPreview(summary: string): string {
  return summary.slice(0, 60);
}
