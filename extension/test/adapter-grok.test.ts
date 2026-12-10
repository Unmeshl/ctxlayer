/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { claudeSelectors } from "../src/adapters/claude";
import { grokSelectors } from "../src/adapters/grok";
import { findComposer, latestTurns, readMessages } from "../src/adapters/read";
import { applySelectorOverrides } from "../src/shared/settings";

const fixture = (name: string) => new JSDOM(readFileSync(path.join(process.cwd(), "test/fixtures", name), "utf8")).window.document;

describe("grok adapter", () => {
  it("reads the latest turns from its own selectors", () => {
    const doc = fixture("grok.html");
    const read = latestTurns(doc, grokSelectors);
    expect(read.user?.text).toBe("Latest user note from Grok");
    expect(read.assistant?.text).toBe("Latest assistant note from Grok");
    expect(readMessages(doc, grokSelectors)[1].actionRow?.getAttribute("data-testid")).toBe("grok-actions");
    expect(findComposer(doc, grokSelectors)?.getAttribute("aria-label")).toBe("Ask Grok");
  });

  it("uses the fallback role and composer selectors", () => {
    const doc = fixture("grok-fallback.html");
    const read = latestTurns(doc, grokSelectors);
    expect(read.user?.text).toBe("Fallback user from Grok");
    expect(read.assistant?.text).toBe("Fallback assistant from Grok");
    expect(findComposer(doc, grokSelectors)?.getAttribute("data-testid")).toBe("grok-composer");
  });

  it("does not read a Claude fixture, and a per-site override can replace the table", () => {
    const doc = fixture("claude.html");
    expect(latestTurns(doc, grokSelectors).turns).toEqual([]);
    expect(findComposer(doc, claudeSelectors)).toBeTruthy();
    const overridden = applySelectorOverrides(grokSelectors, { userMessage: ['[data-testid="user-message"]'] });
    expect(latestTurns(doc, overridden).user?.text).toContain("Claude");
    expect(overridden.assistantMessage).toEqual(grokSelectors.assistantMessage);
  });
});
