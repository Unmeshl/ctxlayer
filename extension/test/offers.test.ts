import { describe, expect, it } from "vitest";
import { FRESH_ADDED, FRESH_BOX_WAIT_MS, FRESH_COPY, FRESH_HAS_TEXT, FRESH_NO_BOX, FRESH_NOT_OPENED, FRESH_UNDO_EDITED, freshBlockedView, freshOfferDue, freshSeedText, freshSeedToast, FRESH_CHAR_THRESHOLD, FRESH_TURN_THRESHOLD, showFreshPill } from "../src/domain/fresh-chat";
import { saveEveryTurnHelp, saveIndicator, savePillLabel, savePillState, turnsReadyToSave, turnShouldSave } from "../src/domain/save-turn";
import { mergeSettings } from "../src/shared/settings";
import { serverBase } from "../src/posts/store";

describe("fresh chat", () => {
  it("offers at 40,000 characters or 30 user turns, and builds the seeded message", () => {
    expect(freshOfferDue(FRESH_CHAR_THRESHOLD - 1, FRESH_TURN_THRESHOLD - 1)).toBe(false);
    expect(freshOfferDue(FRESH_CHAR_THRESHOLD, 1)).toBe(true);
    expect(freshOfferDue(10, FRESH_TURN_THRESHOLD)).toBe(true);
    expect(showFreshPill({
      settingOn: true, enabled: true, hasRoom: true, reachable: true, existingChat: true, dismissed: false, chars: 10, userTurns: 30, contextReady: true,
    })).toBe(true);
    expect(showFreshPill({
      settingOn: false, enabled: true, hasRoom: true, reachable: true, existingChat: true, dismissed: false, chars: 50_000, userTurns: 40, contextReady: true,
    })).toBe(false);
    const seed = freshSeedText({
      room: "product-room",
      timeLabel: "3:10 PM",
      summary: "Launch checklist is 6 of 9 done.",
      messages: [{ author: "maya", when: "11:52", body: "Draft onboarding email is in the shared doc." }],
    });
    expect(seed.text.startsWith("[Fresh chat · from product-room · 3:10 PM]\nHere is the summary of our shared room so far. Please continue from it.")).toBe(true);
    expect(seed.text).toContain("Summary: Launch checklist is 6 of 9 done.");
    expect(seed.text).toContain("[maya 11:52] Draft onboarding email is in the shared doc.");
    expect(seed.text.endsWith("[End summary]")).toBe(true);
    expect(FRESH_COPY.open).toBe("Open fresh chat");
    expect(FRESH_COPY.pill).toBe("↗ Fresh chat");
    expect(FRESH_BOX_WAIT_MS).toBe(10_000);
    const blocked = freshBlockedView();
    expect(blocked.pill).toBe("! Fresh chat not opened");
    expect(`${blocked.title}. ${blocked.body}`).toBe(FRESH_NOT_OPENED);
    expect(blocked.buttons).toEqual(["Not now", "Try again"]);
    expect(freshSeedToast("missing")).toEqual({ text: FRESH_NO_BOX, action: "Copy summary" });
    expect(freshSeedToast("occupied")).toEqual({ text: FRESH_HAS_TEXT, action: "Copy summary" });
    expect(freshSeedToast("added")).toEqual({ text: FRESH_ADDED, action: "Undo" });
    expect(FRESH_UNDO_EDITED).toBe("Can’t undo, you’ve edited it.");
  });
});

describe("save every turn", () => {
  it("stays off until confirmed, and saves only turns that finish after it is on", () => {
    expect(saveEveryTurnHelp("product-room")).toContain("Off by default.");
    expect(saveEveryTurnHelp("")).toContain("your room");
    expect(mergeSettings({ autoSave: true }).saveEveryTurn).toBe(false);
    expect(mergeSettings({ saveEveryTurn: true, saveEveryTurnConfirmed: true }).saveEveryTurn).toBe(true);
    expect(mergeSettings({}).offerFreshChat).toBe(true);
    expect(turnShouldSave({ on: false, paused: false, finishedAt: 20, since: 10 })).toBe(false);
    expect(turnShouldSave({ on: true, paused: true, finishedAt: 20, since: 10 })).toBe(false);
    expect(turnShouldSave({ on: true, paused: false, finishedAt: 5, since: 10 })).toBe(false);
    expect(turnShouldSave({ on: true, paused: false, finishedAt: 20, since: 10 })).toBe(true);
    const messages = [
      { role: "user", key: "u1", ready: true, finishedAt: 1 },
      { role: "assistant", key: "a1", ready: true, finishedAt: 2 },
      { role: "user", key: "u2", ready: true, finishedAt: 11 },
      { role: "assistant", key: "a2", ready: true, finishedAt: 12 },
    ];
    expect(turnsReadyToSave(messages, 10)).toEqual([{ userKey: "u2", assistantKey: "a2" }]);
    expect(savePillState({ on: true, siteOn: true, hasRoom: true, paused: true, failed: true, waiting: true, saving: true, saved: true })).toBe("paused");
    expect(savePillState({ on: true, siteOn: true, hasRoom: true, paused: false, failed: true, waiting: true, saving: false, saved: false })).toBe("failed");
    expect(savePillLabel("waiting", "product-room")).toBe("◷ Waiting to save");
    expect(savePillLabel("idle", "product-room")).toBe("↑ Saving turns to product-room");
    const base = { on: true, siteOn: true, hasRoom: true, paused: false, saving: false, waiting: 0, savedWhen: "", fail: "" as const, room: "product-room" };
    const saved = saveIndicator({ ...base, savedWhen: "3:24 PM" });
    expect(saved.label).toBe("✓ Saved 3:24 PM");
    expect(saved.body).toBe("Last saved to product-room at 3:24 PM.");
    expect(saved.buttons).toEqual(["pause"]);
    const waiting = saveIndicator({ ...base, waiting: 2 });
    expect(waiting.label).toBe("◷ Waiting to save");
    expect(`${waiting.title}. ${waiting.body}`).toBe("Not saved yet. Can’t reach ctxlayer. 2 will save to product-room when the connection is back.");
    expect(waiting.buttons).toEqual(["cancel", "pause"]);
    const rejected = saveIndicator({ ...base, fail: "rejected" });
    expect(rejected.label).toBe("! Not saved");
    expect(rejected.body).toBe("This token wasn’t accepted.");
    expect(rejected.buttons).toEqual(["pause", "try"]);
    const forbidden = saveIndicator({ ...base, fail: "forbidden" });
    expect(forbidden.body).toBe("You can’t use product-room with this token.");
    const conflict = saveIndicator({ ...base, fail: "conflict" });
    expect(conflict.body).toBe("A different message with this id is already in product-room, so this one wasn’t sent.");
    const expired = saveIndicator({ ...base, fail: "expired" });
    expect(expired.body).toBe("This waited more than 24 hours, so it wasn’t saved.");
    expect(expired.buttons).toEqual(["close"]);
    const paused = saveIndicator({ ...base, paused: true, fail: "rejected", waiting: 2, savedWhen: "3:24 PM" });
    expect(paused.label).toBe("‖ Paused in this chat");
    expect(paused.body).toBe("Saving is paused in this chat. Turns that finish while paused aren’t saved later.");
    expect(paused.buttons).toEqual(["resume"]);
  });
});

describe("server base", () => {
  it("drops a query and a fragment", () => {
    expect(serverBase("http://127.0.0.1:8793/?token=1#room")).toBe("http://127.0.0.1:8793");
    expect(serverBase("https://Example.COM:443/ctx/?x=1#y")).toBe("https://example.com/ctx");
  });
});
