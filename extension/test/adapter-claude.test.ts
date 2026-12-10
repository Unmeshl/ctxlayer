/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { claudeSelectors } from "../src/adapters/claude";
import { findComposer, findThread, insertAtCaret, latestTurns, readMessages } from "../src/adapters/read";
import { chatgptSelectors } from "../src/adapters/chatgpt";

const fixture = (name: string) => new JSDOM(readFileSync(path.join(process.cwd(), "test/fixtures", name), "utf8")).window.document;

describe("claude adapter", () => {
  it("reads the latest user and assistant turns from the fixture", () => {
    const doc = fixture("claude.html");
    const read = latestTurns(doc, claudeSelectors);
    expect(read.user?.text).toBe("Latest user note from Claude");
    expect(read.assistant?.text).toBe("Latest assistant note from Claude");
    expect(read.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(findComposer(doc, claudeSelectors)?.getAttribute("contenteditable")).toBe("true");
    const assistant = readMessages(doc, claudeSelectors).find((m) => m.role === "assistant");
    expect(assistant?.actionRow?.getAttribute("data-testid")).toBe("message-actions");
  });

  it("accepts the fallback composer and assistant selectors", () => {
    const doc = fixture("claude-fallback.html");
    expect(latestTurns(doc, claudeSelectors).assistant?.text).toBe("Fallback assistant from Claude");
    const composer = findComposer(doc, claudeSelectors);
    expect(composer).toBeTruthy();
    insertAtCaret(composer!, "Hello");
    expect(composer!.textContent).toContain("keep this draft");
    expect(composer!.textContent).toContain("Hello");
  });

  it("watches the message list, and the document body only when that list is missing", () => {
    const wrapped = new JSDOM(`<div id="thread"><div data-testid="user-message">one</div></div>`).window.document;
    const bare = { ...claudeSelectors, thread: [] };
    expect(findThread(wrapped, bare).id).toBe("thread");
    const marked = new JSDOM(`<main id="conversation"><div data-testid="user-message">one</div></main>`).window.document;
    expect(findThread(marked, claudeSelectors).id).toBe("conversation");
    const loose = new JSDOM(`<div data-testid="user-message">one</div>`).window.document;
    expect(findThread(loose, bare)).toBe(loose.body);
  });

  it("does not read a ChatGPT fixture", () => {
    const doc = fixture("chatgpt.html");
    const read = latestTurns(doc, claudeSelectors);
    expect(read.user).toBeNull();
    expect(read.assistant).toBeNull();
    expect(findComposer(doc, claudeSelectors)).toBeNull();
    expect(latestTurns(doc, chatgptSelectors).user?.text).toContain("ChatGPT");
  });
});
