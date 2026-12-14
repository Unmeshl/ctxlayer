import { describe, expect, it } from "vitest";
import { freshOfferDue, freshSeedText, FRESH_CHAR_THRESHOLD, FRESH_COPY, FRESH_TURN_THRESHOLD, showFreshPill } from "../src/domain/fresh-chat";
import { saveEveryTurnHelp, savePillLabel, savePillState, turnsReadyToSave, turnShouldSave } from "../src/domain/save-turn";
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
  });
});

describe("server base", () => {
  it("drops a query and a fragment", () => {
    expect(serverBase("http://127.0.0.1:8793/?token=1#room")).toBe("http://127.0.0.1:8793");
    expect(serverBase("https://Example.COM:443/ctx/?x=1#y")).toBe("https://example.com/ctx");
  });
});
