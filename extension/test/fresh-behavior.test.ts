/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRESH_ADDED, FRESH_COPY, FRESH_DISMISS_MS, FRESH_HAS_TEXT, FRESH_NO_BOX, FRESH_NOT_OPENED, FRESH_UNDO_EDITED, freshAdding, reflectFreshOffer } from "../src/domain/fresh-chat";
import { saveIndicator, type SaveFail } from "../src/domain/save-turn";
import { applyFreshNotNow, applyOpenResult, DISMISS_TOAST, dismissFreshForNow, dontAskThisChat, fillBlockedDialog, freshDismissedForNow, freshPillHidden, freshStillOffered, GLOBAL_OFF_TOAST, placeFreshSeed, resetFreshDismissedForNow, turnOffAllChats, undoDontAsk, undoTurnOff, type OfferPrefs } from "../src/content/fresh-seed";
import { fillSavePopover, paintSavePill } from "../src/content/save-pill";

afterEach(() => {
  vi.useRealTimers();
  resetFreshDismissedForNow();
  document.body.replaceChildren();
});

describe("fresh chat open and seed", () => {
  it("shows the blocked pill, then the sentence and Try again", () => {
    const pill = document.createElement("button");
    pill.textContent = FRESH_COPY.pill;
    document.body.append(pill);
    applyOpenResult(pill, false);
    expect(pill.textContent).toBe("! Fresh chat not opened");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    let retried = false;
    fillBlockedDialog(dialog, pill, () => {
      retried = true;
    }, () => dialog.remove());
    document.body.append(dialog);
    expect(dialog.textContent).toContain(FRESH_NOT_OPENED);
    const again = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Try again");
    again?.click();
    expect(retried).toBe(true);
    expect(pill.textContent).toBe(FRESH_COPY.pill);
    expect(pill.dataset.blocked).toBeUndefined();
  });

  it("copies the summary after 10 seconds with no prompt box", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    const copied: string[] = [];
    const notices: { text: string; action: string }[] = [];
    const pending = placeFreshSeed({
      text: "SEED TEXT",
      waitMs: 10_000,
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      findBox: () => null,
      copy: (text) => copied.push(text),
      notify: (notice) => {
        notices.push({ text: notice.text, action: notice.action });
        if (notice.action === "Copy summary") notice.run();
      },
    });
    await vi.advanceTimersByTimeAsync(12_000);
    await pending;
    expect(notices).toEqual([{ text: FRESH_NO_BOX, action: "Copy summary" }]);
    expect(copied).toEqual(["SEED TEXT"]);
  });

  it("leaves a prompt box that already has text", async () => {
    const box = document.createElement("textarea");
    box.value = "draft I typed";
    const copied: string[] = [];
    const notices: { text: string; action: string }[] = [];
    await placeFreshSeed({
      text: "SEED TEXT",
      waitMs: 0,
      now: () => Date.now(),
      sleep: async () => undefined,
      findBox: () => box,
      copy: (text) => copied.push(text),
      notify: (notice) => {
        notices.push({ text: notice.text, action: notice.action });
        if (notice.action === "Copy summary") notice.run();
      },
    });
    expect(box.value).toBe("draft I typed");
    expect(notices).toEqual([{ text: FRESH_HAS_TEXT, action: "Copy summary" }]);
    expect(copied).toEqual(["SEED TEXT"]);
  });

  it("undo removes an unchanged seed and refuses an edited one", async () => {
    const box = document.createElement("textarea");
    let undo = (): void => undefined;
    const notices: string[] = [];
    await placeFreshSeed({
      text: "SEED TEXT",
      waitMs: 0,
      now: () => Date.now(),
      sleep: async () => undefined,
      findBox: () => box,
      copy: () => undefined,
      notify: (notice) => {
        notices.push(notice.text);
        if (notice.action === "Undo") undo = notice.run;
      },
    });
    expect(box.value.trim()).toBe("SEED TEXT");
    undo();
    expect(box.value.trim()).toBe("");
    expect(notices).toEqual(["✓ Summary added. Review it, then send. Nothing was sent for you."]);

    box.value = "";
    notices.length = 0;
    await placeFreshSeed({
      text: "SEED TEXT",
      waitMs: 0,
      now: () => Date.now(),
      sleep: async () => undefined,
      findBox: () => box,
      copy: () => undefined,
      notify: (notice) => {
        notices.push(notice.text);
        if (notice.action === "Undo") undo = notice.run;
      },
    });
    box.value = "SEED TEXT and a sentence I added";
    undo();
    expect(box.value).toBe("SEED TEXT and a sentence I added");
    expect(notices.at(-1)).toBe(FRESH_UNDO_EDITED);
  });

  it("shows Adding the room summary while the prompt box is missing, then clears it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    const host = document.createElement("div");
    document.body.append(host);
    const show = (text: string) => {
      host.querySelector(".toast")?.remove();
      const node = document.createElement("div");
      node.className = "toast";
      node.textContent = text;
      host.append(node);
    };
    let box: HTMLTextAreaElement | null = null;
    const pending = placeFreshSeed({
      text: "SEED TEXT",
      room: "product-room",
      waitMs: 10_000,
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      findBox: () => box,
      copy: () => undefined,
      onWait: show,
      onDone: () => host.querySelector(".toast")?.remove(),
      notify: (notice) => show(notice.text),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.textContent).toBe(freshAdding("product-room"));
    box = document.createElement("textarea");
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    expect(host.textContent).toBe(FRESH_ADDED);
    expect(host.textContent).not.toContain("Adding");
  });

  it("clears Adding the room summary when the prompt box never appears", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    const host = document.createElement("div");
    const show = (text: string) => {
      host.querySelector(".toast")?.remove();
      const node = document.createElement("div");
      node.className = "toast";
      node.textContent = text;
      host.append(node);
    };
    const pending = placeFreshSeed({
      text: "SEED TEXT",
      room: "product-room",
      waitMs: 10_000,
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      findBox: () => null,
      copy: () => undefined,
      onWait: show,
      onDone: () => host.querySelector(".toast")?.remove(),
      notify: (notice) => show(notice.text),
    });
    await vi.advanceTimersByTimeAsync(12_000);
    await pending;
    expect(host.textContent).toBe(FRESH_NO_BOX);
    expect(host.textContent).not.toContain("Adding");
  });
});

describe("Not now", () => {
  it("hides this chat until reload and leaves the other chat", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    const here = document.createElement("button");
    const other = document.createElement("button");
    here.hidden = false;
    other.hidden = false;
    applyFreshNotNow(here, "claude", "/chat/a");
    expect(here.hidden).toBe(true);
    expect(document.body.querySelector(".toast")).toBeNull();
    expect(freshDismissedForNow("claude", "/chat/a")).toBe(true);
    expect(freshDismissedForNow("claude", "/chat/b")).toBe(false);
    expect(freshPillHidden({ forNow: true, blocked: false, offered: true })).toBe(true);
    expect(freshPillHidden({ forNow: false, blocked: false, offered: true })).toBe(false);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(freshDismissedForNow("claude", "/chat/a")).toBe(true);
    expect(here.hidden).toBe(true);
    resetFreshDismissedForNow();
    expect(freshDismissedForNow("claude", "/chat/a")).toBe(false);
    expect(freshPillHidden({ forNow: freshDismissedForNow("claude", "/chat/a"), blocked: false, offered: true })).toBe(false);
    expect(other.hidden).toBe(false);
    dismissFreshForNow("claude", "/chat/a");
    expect(freshDismissedForNow("chatgpt", "/chat/a")).toBe(false);
  });
});

describe("fresh chat dismiss controls", () => {
  it("hides one chat for 7 days and leaves the others", () => {
    const now = 1_700_000_000_000;
    let prefs: OfferPrefs = { offerOn: true, dismissedUntil: {} };
    prefs = dontAskThisChat(prefs, "claude", "/chat/a", now, FRESH_DISMISS_MS);
    expect(prefs.dismissedUntil["claude\u001f/chat/a"]).toBe(now + FRESH_DISMISS_MS);
    expect(freshStillOffered(prefs, "claude", "/chat/a", now + 1)).toBe(false);
    expect(freshStillOffered(prefs, "claude", "/chat/b", now + 1)).toBe(true);
    expect(freshStillOffered(prefs, "claude", "/chat/a", now + FRESH_DISMISS_MS)).toBe(true);
    expect(DISMISS_TOAST).toBe("Won’t offer a fresh chat in this chat again.");
    expect(FRESH_COPY.dontAsk).toBe("Don’t ask again in this chat");
    const undone = undoDontAsk(prefs, "claude", "/chat/a");
    expect(freshStillOffered(undone, "claude", "/chat/a", now + 1)).toBe(true);
  });

  it("turns the options switch off for every chat and keeps per-chat dismissals", () => {
    const now = 1_700_000_000_000;
    let prefs = dontAskThisChat({ offerOn: true, dismissedUntil: {} }, "claude", "/chat/a", now, FRESH_DISMISS_MS);
    prefs = turnOffAllChats(prefs);
    const sw = document.createElement("button");
    const reset = document.createElement("button");
    reflectFreshOffer(sw, reset, prefs.offerOn, Object.keys(prefs.dismissedUntil).length);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(reset.hidden).toBe(true);
    expect(freshStillOffered(prefs, "claude", "/chat/b", now + 1)).toBe(false);
    expect(GLOBAL_OFF_TOAST).toBe("Fresh chat offers are off. Turn them back on in Settings.");
    expect(FRESH_COPY.turnOff).toBe("Turn off for all chats");
    prefs = undoTurnOff(prefs);
    reflectFreshOffer(sw, reset, prefs.offerOn, Object.keys(prefs.dismissedUntil).length);
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(reset.hidden).toBe(false);
    expect(freshStillOffered(prefs, "claude", "/chat/a", now + 1)).toBe(false);
    expect(freshStillOffered(prefs, "claude", "/chat/b", now + 1)).toBe(true);
  });
});

describe("save pill states", () => {
  const base = { on: true, siteOn: true, hasRoom: true, paused: false, saving: false, waiting: 0, savedWhen: "", fail: "" as SaveFail, room: "product-room" };

  function press(view: ReturnType<typeof saveIndicator>): { pill: HTMLButtonElement; body: HTMLElement; footer: HTMLElement } {
    const pill = document.createElement("button");
    const body = document.createElement("div");
    const footer = document.createElement("div");
    paintSavePill(pill, view);
    pill.addEventListener("click", () => fillSavePopover(body, footer, view, {}));
    pill.click();
    return { pill, body, footer };
  }

  it("shows saved, and the pressed line names the room and time", () => {
    const shown = press(saveIndicator({ ...base, savedWhen: "3:24 PM" }));
    expect(shown.pill.textContent).toBe("✓ Saved 3:24 PM");
    expect(shown.pill.classList.contains("done")).toBe(true);
    expect(shown.body.textContent).toBe("Last saved to product-room at 3:24 PM.");
    expect(shown.footer.textContent).toBe("Pause in this chat");
  });

  it("shows saving", () => {
    const shown = press(saveIndicator({ ...base, saving: true }));
    expect(shown.pill.textContent).toBe("⟳ Saving…");
    expect(shown.pill.classList.contains("busy")).toBe(true);
  });

  it("shows waiting", () => {
    const shown = press(saveIndicator({ ...base, waiting: 2 }));
    expect(shown.pill.textContent).toBe("◷ Waiting to save");
    expect(shown.pill.classList.contains("warn")).toBe(true);
    expect(shown.body.textContent).toContain("Can’t reach ctxlayer. 2 will save to product-room when the connection is back.");
  });

  it("shows a rejected token", () => {
    const shown = press(saveIndicator({ ...base, fail: "rejected" }));
    expect(shown.pill.textContent).toBe("! Not saved");
    expect(shown.pill.classList.contains("danger")).toBe(true);
    expect(shown.body.textContent).toContain("This token wasn’t accepted.");
  });

  it("shows a room the token cannot use", () => {
    const shown = press(saveIndicator({ ...base, fail: "forbidden" }));
    expect(shown.body.textContent).toContain("You can’t use product-room with this token.");
  });

  it("shows a 409 conflict", () => {
    const shown = press(saveIndicator({ ...base, fail: "conflict" }));
    expect(shown.body.textContent).toContain("A different message with this id is already in product-room, so this one wasn’t sent.");
  });

  it("shows expiry with only close", () => {
    const shown = press(saveIndicator({ ...base, fail: "expired" }));
    expect(shown.body.textContent).toContain("This waited more than 24 hours, so it wasn’t saved.");
    expect(shown.footer.textContent).toBe("Close");
  });

  it("shows paused ahead of a failure", () => {
    const shown = press(saveIndicator({ ...base, paused: true, fail: "rejected", waiting: 2, savedWhen: "3:24 PM" }));
    expect(shown.pill.textContent).toBe("‖ Paused in this chat");
    expect(shown.pill.classList.contains("busy")).toBe(true);
    expect(shown.body.textContent).toBe("Saving is paused in this chat. Turns that finish while paused aren’t saved later.");
    expect(shown.footer.textContent).toBe("Resume");
  });
});
