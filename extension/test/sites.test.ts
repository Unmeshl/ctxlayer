import { describe, expect, it } from "vitest";
import { describeSite, displayedSites, siteSwitchOn, withSite } from "../src/domain/sites";

describe("site switch", () => {
  it("stays on from the saved setting and the permission when every tab is closed", () => {
    const stored = { claude: true, chatgpt: false, grok: false };
    const permitted = { claude: true, chatgpt: false, grok: false };
    expect(siteSwitchOn(true, true)).toBe(true);
    expect(displayedSites(stored, permitted).claude).toBe(true);
    expect(withSite(stored, "claude", true).claude).toBe(true);
  });

  it("is off when the setting is off or the site permission is missing", () => {
    expect(siteSwitchOn(true, false)).toBe(false);
    expect(siteSwitchOn(false, true)).toBe(false);
    expect(displayedSites({ claude: true, chatgpt: true, grok: true }, { claude: false, chatgpt: true, grok: false })).toEqual({
      claude: false,
      chatgpt: true,
      grok: false,
    });
  });

  it("uses the open-to-check line until a real check, and not-found only after a miss", () => {
    const open = describeSite({ on: true, check: "unchecked", host: "claude.ai" });
    expect(open.text).toBe("On · open claude.ai to check");
    expect(open.tone).toBe("muted");
    expect(open.parts).toEqual([
      { text: "On · open " },
      { text: "claude.ai", href: "https://claude.ai/" },
      { text: " to check" },
    ]);
    const missing = describeSite({ on: true, check: "missing", host: "claude.ai" });
    expect(missing.text).toBe("Prompt box not found · the page may have changed");
    expect(missing.tone).toBe("warn");
    expect(describeSite({ on: true, check: "found", host: "chatgpt.com", fresh: true }).text).toBe("Prompt box found · checked just now");
    expect(describeSite({ on: true, check: "found", host: "chatgpt.com", at: Date.UTC(2026, 11, 10, 17, 4), fresh: false }).text).toContain("Prompt box found · checked ");
    expect(describeSite({ on: false, check: "unchecked", host: "grok.com" }).text).toBe("Off · extension does nothing on this site");
  });
});
