import type { SiteId } from "../shared/types";

/** One constant. Tune after the build if the offer shows too early or too late. */
export const FRESH_CHAR_THRESHOLD = 40_000;
export const FRESH_TURN_THRESHOLD = 30;
export const FRESH_SEED_CAP = 2_000;
export const FRESH_DISMISS_MS = 7 * 24 * 60 * 60 * 1000;
export const FRESH_SEED_TTL_MS = 2 * 60 * 1000;

export const FRESH_COPY = {
  pill: "↗ Fresh chat",
  setting: "Offer a fresh chat when a chat gets long",
  help: "Shows a Fresh chat button above the prompt box. You see the summary first, and nothing is sent for you.",
  reset: "Reset dismissed chats",
  notNow: "Not now",
  open: "Open fresh chat",
  close: "Close",
  tryAgain: "Try again",
  signIn: "Sign in",
  copySummary: "Copy summary",
  dontAsk: "Don’t ask again in this chat",
  turnOff: "Turn off for all chats",
  undo: "Undo",
  dontOffer: "Don’t offer in this chat",
} as const;

export function freshTitle(room: string): string {
  return `Fresh chat from ${room}`;
}

export function freshOfferLine(room: string): string {
  return `This chat is long. Start a fresh one with the ${room} summary as its first message.`;
}

export const FRESH_HINT = "This exact text goes into the new chat’s prompt box. You press send.";
export const FRESH_DRAFT_HINT = "What you’ve typed here stays in this chat.";

export function freshLoading(room: string): string {
  return `Getting the summary from ${room}…`;
}

export function freshCounter(used: number): string {
  return `${used.toLocaleString("en-US")} / 2,000 characters`;
}

export const FRESH_TRIMMED = "Trimmed to fit. The summary is kept; older messages are left out.";

export function freshUnreachable(): string {
  return "Can’t reach ctxlayer. Your chat is untouched.";
}

export function freshSignedOut(): string {
  return "You’re signed out. Sign in to read your room. Your chat is untouched.";
}

export function freshEmpty(room: string): string {
  return `Nothing to start from yet. There are no messages in ${room}.`;
}

export const FRESH_NOT_OPENED = "The new chat didn’t open. Your chat is untouched.";
export const FRESH_NOT_OPENED_PILL = "! Fresh chat not opened";
export const FRESH_OPENING = "⟳ Opening fresh chat…";

export function freshAdding(room: string): string {
  return `⟳ Adding the ${room} summary…`;
}

export const FRESH_ADDED = "✓ Summary added. Review it, then send. Nothing was sent for you.";
export const FRESH_OPENED = "Fresh chat opened in a new tab.";
export const FRESH_WONT_OFFER = "Won’t offer a fresh chat in this chat again.";
export const FRESH_OFFERS_OFF = "Fresh chat offers are off. Turn them back on in Settings.";
export const FRESH_NO_BOX = "Couldn’t add the summary. The prompt box wasn’t found.";
export const FRESH_HAS_TEXT = "This chat’s prompt box already has text, so the summary wasn’t added.";
export const FRESH_UNDO_EDITED = "Can’t undo, you’ve edited it.";
/** How long the new chat waits for a prompt box before the timeout toast. */
export const FRESH_BOX_WAIT_MS = 10_000;

export type FreshSeedKind = "added" | "missing" | "occupied";

/** Toast on the new chat. Copy is the spec sentence; the button is Undo or Copy summary. */
export function freshSeedToast(kind: FreshSeedKind): { text: string; action: "Undo" | "Copy summary" } {
  if (kind === "added") return { text: FRESH_ADDED, action: "Undo" };
  if (kind === "missing") return { text: FRESH_NO_BOX, action: "Copy summary" };
  return { text: FRESH_HAS_TEXT, action: "Copy summary" };
}

/** Old chat when the new tab did not open. */
export function freshBlockedView(): { pill: string; title: string; body: string; buttons: ["Not now", "Try again"] } {
  return {
    pill: FRESH_NOT_OPENED_PILL,
    title: "The new chat didn’t open",
    body: "Your chat is untouched.",
    buttons: ["Not now", "Try again"],
  };
}

export function freshOfferDue(chars: number, userTurns: number): boolean {
  return chars >= FRESH_CHAR_THRESHOLD || userTurns >= FRESH_TURN_THRESHOLD;
}

export function showFreshPill(input: {
  settingOn: boolean;
  enabled: boolean;
  hasRoom: boolean;
  reachable: boolean;
  existingChat: boolean;
  dismissed: boolean;
  chars: number;
  userTurns: number;
  contextReady: boolean;
}): boolean {
  return input.settingOn && input.enabled && input.hasRoom && input.reachable && input.existingChat && !input.dismissed && input.contextReady && freshOfferDue(input.chars, input.userTurns);
}

export function freshChatKey(site: string, path: string): string {
  return `${site}\u001f${path}`;
}

export function freshDismissed(until: number | undefined, now: number): boolean {
  return typeof until === "number" && until > now;
}

/** The options switch shows the global offer. Reset shows only while that switch is on and a chat is dismissed. */
export function reflectFreshOffer(button: HTMLButtonElement, reset: HTMLElement, offerOn: boolean, dismissedCount: number): void {
  button.setAttribute("aria-checked", String(offerOn));
  reset.hidden = !(offerOn && dismissedCount > 0);
}

export interface FreshSeedInput {
  room: string;
  timeLabel: string;
  summary: string;
  messages: { author: string; when: string; body: string }[];
}

/** Plain-text first message. Cap is fixed at 2,000 and does not follow the insert setting. */
export function freshSeedText(input: FreshSeedInput): { text: string; trimmed: boolean; used: number } {
  const summary = (input.summary || "").trim();
  const messages = input.messages.filter((message) => message.body);
  const full = renderFresh(input.room, input.timeLabel, summary, messages);
  if (full.length <= FRESH_SEED_CAP) return { text: full, trimmed: false, used: full.length };
  let kept = messages.slice();
  let text = full;
  while (kept.length && text.length > FRESH_SEED_CAP) {
    kept = kept.slice(1);
    text = renderFresh(input.room, input.timeLabel, summary, kept);
  }
  if (text.length > FRESH_SEED_CAP) {
    const head = `[Fresh chat · from ${input.room} · ${input.timeLabel}]\nHere is the summary of our shared room so far. Please continue from it.\n\nSummary: `;
    const tail = `\n\nNewest messages:\n\n[End summary]`;
    const budget = Math.max(0, FRESH_SEED_CAP - head.length - tail.length);
    text = head + summary.slice(0, budget) + tail;
  }
  return { text, trimmed: true, used: text.length };
}

function renderFresh(room: string, timeLabel: string, summary: string, messages: { author: string; when: string; body: string }[]): string {
  const lines = messages.map((message) => `[${message.author}${message.when ? ` ${message.when}` : ""}] ${message.body}`);
  return `[Fresh chat · from ${room} · ${timeLabel}]\nHere is the summary of our shared room so far. Please continue from it.\n\nSummary: ${summary}\n\nNewest messages:\n${lines.join("\n")}\n[End summary]`;
}

export function newChatUrl(site: SiteId): string {
  if (site === "claude") return "https://claude.ai/new";
  if (site === "chatgpt") return "https://chatgpt.com/";
  return "https://grok.com/";
}

export interface PendingSeed {
  id: string;
  site: SiteId;
  room: string;
  text: string;
  created: number;
  tabId?: number;
}

export function seedUsable(seed: PendingSeed | null, now: number, tabId: number | undefined): seed is PendingSeed {
  if (!seed) return false;
  if (now - seed.created > FRESH_SEED_TTL_MS) return false;
  if (tabId == null || seed.tabId !== tabId) return false;
  return true;
}
