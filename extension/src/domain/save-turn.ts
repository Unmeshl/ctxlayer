export const SAVE_COPY = {
  setting: "Save every turn",
  confirmTitle: "Save every turn without a preview?",
  cancel: "Cancel",
  turnOn: "Turn on",
  chooseRoom: "Choose a room first.",
  pause: "Pause in this chat",
  resume: "Resume",
  cancelWaiting: "Cancel waiting",
  tryAgain: "Try again",
  close: "Close",
  popTitle: "Save every turn",
} as const;

export function saveEveryTurnHelp(room: string): string {
  const name = room.trim() || "your room";
  return `Off by default. When on, each finished turn is saved to ${name} without a preview: your message and the answer. Each is saved as the short summary a post preview shows, and the full text stays on this computer.`;
}

export function saveConfirmBody(room: string): string {
  const name = room.trim() || "your room";
  return `From now on, when an answer finishes on claude.ai, chatgpt.com or grok.com, your message and the answer are each saved to ${name}. Each is saved as the short summary a post preview would show. The full text stays on this computer. Turns from before now aren’t saved, and nothing you type is sent to the chat for you.`;
}

export function saveConfirmIdentity(identity: string): string {
  return `Saving as ${identity || "—"} · via extension`;
}

export type SavePill = "hidden" | "idle" | "saving" | "saved" | "waiting" | "failed" | "paused";

/** Paused wins. Otherwise failed, then waiting, then saving, then saved, then idle. */
export function savePillState(input: {
  on: boolean;
  siteOn: boolean;
  hasRoom: boolean;
  paused: boolean;
  failed: boolean;
  waiting: boolean;
  saving: boolean;
  saved: boolean;
}): SavePill {
  if (!input.on || !input.siteOn || !input.hasRoom) return "hidden";
  if (input.paused) return "paused";
  if (input.failed) return "failed";
  if (input.waiting) return "waiting";
  if (input.saving) return "saving";
  if (input.saved) return "saved";
  return "idle";
}

export function savePillLabel(state: SavePill, room: string, when = ""): string {
  if (state === "idle") return `↑ Saving turns to ${room}`;
  if (state === "saving") return "⟳ Saving…";
  if (state === "saved") return `✓ Saved ${when}`;
  if (state === "waiting") return "◷ Waiting to save";
  if (state === "failed") return "! Not saved";
  if (state === "paused") return "‖ Paused in this chat";
  return "";
}

export function savePillBody(state: SavePill, room: string, when = "", waiting = 0): string {
  if (state === "saved") return `Last saved to ${room} at ${when}.`;
  if (state === "waiting") return `Not saved yet. Can’t reach ctxlayer. ${waiting} will save to ${room} when the connection is back.`;
  if (state === "paused") return "Saving is paused in this chat. Turns that finish while paused aren’t saved later.";
  if (state === "failed") return "This token wasn’t accepted.";
  return `Every finished turn in this chat is saved to ${room}: your message and the answer, as a short summary.`;
}

export const SAVE_EXPIRED = "This waited more than 24 hours, so it wasn’t saved.";
export const SAVE_FOOTER_ON = (room: string) => `Every finished turn is saved to ${room}.`;
export const SAVE_FOOTER_OFF = "Nothing is posted unless you choose.";
export const SAVE_POPUP_ON = (room: string) => `↑ Saving every turn to ${room}`;
export const SAVE_POPUP_PAUSED = "‖ Paused in this chat";
export const SAVE_POPUP_CHANGED = "‖ Not saving: this page may have changed";

export function saveChatKey(site: string, path: string): string {
  return `${site}\u001f${path}`;
}

/** A turn is saved only if it finishes after the switch is on and the chat is not paused. */
export function turnShouldSave(input: { on: boolean; paused: boolean; finishedAt: number; since: number | null }): boolean {
  if (!input.on || input.paused || input.since == null) return false;
  return input.finishedAt >= input.since;
}

/**
 * The answer must be ready and have settled at or after the switch turned on.
 * The user message immediately before it is saved with it. Earlier finished turns are not.
 */
export function turnsReadyToSave(
  messages: { role: string; key: string; ready: boolean; finishedAt: number }[],
  since: number | null,
): { userKey: string; assistantKey: string }[] {
  if (since == null) return [];
  const out: { userKey: string; assistantKey: string }[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || message.role !== "assistant" || !message.ready || message.finishedAt < since) continue;
    const previous = [...messages.slice(0, i)].reverse().find((item) => item.role === "user");
    if (!previous) continue;
    out.push({ userKey: previous.key, assistantKey: message.key });
  }
  return out;
}
