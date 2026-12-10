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
