/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { chatgptSelectors } from "../src/adapters/chatgpt";
import { findComposer, insertAtCaret, latestTurns } from "../src/adapters/read";
import { grokSelectors } from "../src/adapters/grok";

const fixture = (name: string) => new JSDOM(readFileSync(path.join(process.cwd(), "test/fixtures", name), "utf8")).window.document;

describe("chatgpt adapter", () => {
  it("reads the latest turns and keeps the draft when inserting", () => {
    const doc = fixture("chatgpt.html");
    const read = latestTurns(doc, chatgptSelectors);
    expect(read.user?.text).toBe("Latest user note from ChatGPT");
    expect(read.assistant?.text).toBe("Latest assistant note from ChatGPT");
    const composer = findComposer(doc, chatgptSelectors) as HTMLTextAreaElement;
    composer.selectionStart = composer.value.length;
    composer.selectionEnd = composer.value.length;
    insertAtCaret(composer, "[Room context · room · 12:04 PM]\nSummary: x\n[End room context]");
    expect(composer.value.startsWith("draft stays")).toBe(true);
    expect(composer.value).toContain("[End room context]");
  });

  it("uses the fallback textarea selector", () => {
    const doc = fixture("chatgpt-fallback.html");
    expect(latestTurns(doc, chatgptSelectors).user?.text).toBe("Fallback user from ChatGPT");
    expect(findComposer(doc, chatgptSelectors)?.tagName).toBe("TEXTAREA");
  });

  it("does not read a Grok fixture", () => {
    const doc = fixture("grok.html");
    expect(latestTurns(doc, chatgptSelectors).turns).toEqual([]);
    expect(findComposer(doc, chatgptSelectors)).toBeNull();
    expect(latestTurns(doc, grokSelectors).assistant?.text).toContain("Grok");
  });
});
