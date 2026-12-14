import { insertAtCaret, undoInsert } from "../adapters/read";
import {
  FRESH_COPY,
  FRESH_UNDO_EDITED,
  FRESH_WONT_OFFER,
  FRESH_OFFERS_OFF,
  freshAdding,
  freshBlockedView,
  freshChatKey,
  freshDismissed,
  freshSeedToast,
} from "../domain/fresh-chat";

export interface FreshNotice {
  text: string;
  action: string;
  run: () => void;
}

/** Wait for the new chat's prompt box, then insert, copy, or leave it alone. */
export async function placeFreshSeed(input: {
  text: string;
  room?: string;
  waitMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  findBox: () => HTMLElement | null;
  copy: (text: string) => void;
  notify: (notice: FreshNotice) => void;
  onWait?: (text: string) => void;
  onDone?: () => void;
}): Promise<void> {
  const deadline = input.now() + input.waitMs;
  input.onWait?.(freshAdding((input.room || "").trim() || "the room"));
  let box: HTMLElement | null = null;
  try {
    while (input.now() <= deadline) {
      box = input.findBox();
      if (box) break;
      await input.sleep(200);
    }
  } finally {
    input.onDone?.();
  }
  if (!box) {
    const missing = freshSeedToast("missing");
    input.notify({ text: missing.text, action: missing.action, run: () => input.copy(input.text) });
    return;
  }
  if (boxHasText(box)) {
    const occupied = freshSeedToast("occupied");
    input.notify({ text: occupied.text, action: occupied.action, run: () => input.copy(input.text) });
    return;
  }
  insertAtCaret(box, input.text);
  const added = freshSeedToast("added");
  const seeded = box;
  input.notify({
    text: added.text,
    action: added.action,
    run: () => {
      if (!seedUnchanged(seeded, input.text)) {
        input.notify({ text: FRESH_UNDO_EDITED, action: "", run: () => undefined });
        return;
      }
      undoInsert(seeded, input.text);
    },
  });
}

export function applyOpenResult(pill: HTMLButtonElement, ok: boolean): void {
  pill.disabled = false;
  if (ok) {
    delete pill.dataset.blocked;
    pill.textContent = FRESH_COPY.pill;
    return;
  }
  pill.dataset.blocked = "1";
  pill.textContent = freshBlockedView().pill;
}

/** The dialog shown when the blocked pill is pressed. Try again clears the blocked pill. */
export function fillBlockedDialog(parent: HTMLElement, pill: HTMLButtonElement, onTry: () => void, onNotNow: () => void): void {
  const blocked = freshBlockedView();
  parent.replaceChildren();
  const title = document.createElement("b");
  title.textContent = blocked.title;
  parent.append(title, document.createTextNode(`. ${blocked.body}`));
  for (const label of blocked.buttons) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", () => {
      if (label === "Try again") {
        delete pill.dataset.blocked;
        pill.textContent = FRESH_COPY.pill;
        onTry();
        return;
      }
      onNotNow();
    });
    parent.append(button);
  }
}

export interface OfferPrefs {
  offerOn: boolean;
  dismissedUntil: Record<string, number>;
}

export function dontAskThisChat(prefs: OfferPrefs, site: string, path: string, now: number, forMs: number): OfferPrefs {
  return {
    offerOn: prefs.offerOn,
    dismissedUntil: { ...prefs.dismissedUntil, [freshChatKey(site, path)]: now + forMs },
  };
}

export function undoDontAsk(prefs: OfferPrefs, site: string, path: string): OfferPrefs {
  const dismissedUntil = { ...prefs.dismissedUntil };
  delete dismissedUntil[freshChatKey(site, path)];
  return { offerOn: prefs.offerOn, dismissedUntil };
}

export function turnOffAllChats(prefs: OfferPrefs): OfferPrefs {
  return { offerOn: false, dismissedUntil: { ...prefs.dismissedUntil } };
}

export function undoTurnOff(prefs: OfferPrefs): OfferPrefs {
  return { offerOn: true, dismissedUntil: { ...prefs.dismissedUntil } };
}

/** This chat only, until the content script is created again (a tab reload). Not stored. */
const hiddenUntilReload = new Set<string>();

export function dismissFreshForNow(site: string, path: string): void {
  hiddenUntilReload.add(freshChatKey(site, path));
}

export function freshDismissedForNow(site: string, path: string): boolean {
  return hiddenUntilReload.has(freshChatKey(site, path));
}

export function resetFreshDismissedForNow(): void {
  hiddenUntilReload.clear();
}

export function applyFreshNotNow(pill: HTMLButtonElement, site: string, path: string): void {
  dismissFreshForNow(site, path);
  pill.hidden = true;
}

/** Not now hides this chat even when the offer would still show. A reload clears that. */
export function freshPillHidden(input: { forNow: boolean; blocked: boolean; offered: boolean }): boolean {
  if (input.forNow) return true;
  if (input.blocked) return false;
  return !input.offered;
}

export function freshStillOffered(prefs: OfferPrefs, site: string, path: string, now: number): boolean {
  if (!prefs.offerOn) return false;
  return !freshDismissed(prefs.dismissedUntil[freshChatKey(site, path)], now);
}

export const DISMISS_TOAST = FRESH_WONT_OFFER;
export const GLOBAL_OFF_TOAST = FRESH_OFFERS_OFF;

function boxHasText(box: HTMLElement): boolean {
  if (box instanceof HTMLTextAreaElement || box instanceof HTMLInputElement) return box.value.trim().length > 0;
  return (box.textContent ?? "").trim().length > 0;
}

function seedUnchanged(box: HTMLElement, text: string): boolean {
  const needle = text.trim();
  if (box instanceof HTMLTextAreaElement || box instanceof HTMLInputElement) {
    return box.value.trim() === needle;
  }
  return (box.textContent ?? "").replace(/^\n+/, "").trim() === needle;
}
